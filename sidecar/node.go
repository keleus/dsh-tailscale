package main

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

var nonDNSChars = regexp.MustCompile(`[^a-z0-9-]+`)
var urlInLogRegex = regexp.MustCompile(`https://[a-zA-Z0-9._~:/?#\[\]@!$&'()*+,;=%-]+`)

// EmbeddedNode wraps tsnet.Server, interactive login watching, peer discovery,
// server reverse-proxy exposure, and client P2P loopback tunnels.
type EmbeddedNode struct {
	mu           sync.Mutex
	writer       *JSONWriter
	ts           *tsnet.Server
	lc           *local.Client
	watchCancel  context.CancelFunc
	hostname     string
	stateDir     string
	controlURL   string
	backendState string
	authURL      string
	lastError    string

	expose  *ServerProxy
	tunnels *TunnelManager
}

func NewEmbeddedNode(writer *JSONWriter, defaultHostname, defaultStateDir string) *EmbeddedNode {
	if defaultHostname == "" {
		defaultHostname = defaultNodeHostname()
	}
	return &EmbeddedNode{
		writer:       writer,
		hostname:     sanitizeHostname(defaultHostname),
		stateDir:     defaultStateDir,
		backendState: "Stopped",
		expose:       NewServerProxy(),
		tunnels:      NewTunnelManager(),
	}
}

func defaultNodeHostname() string {
	host, err := os.Hostname()
	if err != nil || host == "" {
		return "dsh-node"
	}
	host = strings.Split(host, ".")[0]
	return sanitizeHostname("dsh-" + host)
}

func sanitizeHostname(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = nonDNSChars.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if s == "" {
		return "dsh-node"
	}
	if len(s) > 63 {
		s = strings.TrimRight(s[:63], "-")
	}
	return s
}

func (n *EmbeddedNode) ensureStartedLocked(params LoginParams) error {
	if params.Hostname != "" {
		n.hostname = sanitizeHostname(params.Hostname)
	}
	if params.StateDir != "" {
		n.stateDir = params.StateDir
	}
	if params.ControlURL != "" {
		n.controlURL = strings.TrimSpace(params.ControlURL)
	}
	if n.stateDir == "" {
		home, _ := os.UserHomeDir()
		n.stateDir = filepath.Join(home, ".dsh", "tailscale", "tsnet-state")
	}

	// If already running with different hostname/stateDir/controlURL, restart cleanly.
	if n.ts != nil {
		return nil
	}

	if err := os.MkdirAll(n.stateDir, 0o700); err != nil {
		return fmt.Errorf("create tsnet state dir %s: %w", n.stateDir, err)
	}

	s := &tsnet.Server{
		Dir:        n.stateDir,
		Hostname:   n.hostname,
		AuthKey:    strings.TrimSpace(params.AuthKey),
		ControlURL: n.controlURL,
		Ephemeral:  params.Ephemeral,
		Logf: func(format string, args ...any) {
			// Keep noisy wireguard logs out of stdout; surface warnings to stderr.
			msg := fmt.Sprintf(format, args...)
			if strings.Contains(strings.ToLower(msg), "error") {
				fmt.Fprintf(os.Stderr, "[tsnet] %s\n", msg)
			}
		},
		UserLogf: func(format string, args ...any) {
			msg := fmt.Sprintf(format, args...)
			n.writer.Log("info", msg)
			if match := urlInLogRegex.FindString(msg); match != "" && strings.Contains(match, "login") {
				n.mu.Lock()
				changed := n.authURL != match
				n.authURL = match
				n.mu.Unlock()
				if changed {
					go n.emitState()
				}
			}
		},
	}

	if err := s.Start(); err != nil {
		return fmt.Errorf("start tsnet server: %w", err)
	}

	lc, err := s.LocalClient()
	if err != nil {
		_ = s.Close()
		return fmt.Errorf("get tsnet local client: %w", err)
	}

	watchCtx, cancel := context.WithCancel(context.Background())
	n.ts = s
	n.lc = lc
	n.watchCancel = cancel
	n.backendState = "Starting"
	n.lastError = ""

	go n.watchIPNBus(watchCtx, lc)
	return nil
}

func (n *EmbeddedNode) watchIPNBus(ctx context.Context, lc *local.Client) {
	mask := ipn.NotifyInitialState | ipn.NotifyInitialStatus | ipn.NotifyPeerChanges
	for {
		if ctx.Err() != nil {
			return
		}
		watcher, err := lc.WatchIPNBus(ctx, mask)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			n.writer.Log("warn", fmt.Sprintf("WatchIPNBus retry: %v", err))
			select {
			case <-ctx.Done():
				return
			case <-time.After(1 * time.Second):
				continue
			}
		}

		for {
			notify, err := watcher.Next()
			if err != nil {
				_ = watcher.Close()
				break
			}
			changed := false
			n.mu.Lock()
			if notify.State != nil {
				nextState := notify.State.String()
				if n.backendState != nextState {
					n.backendState = nextState
					changed = true
				}
				if *notify.State == ipn.Running {
					if n.authURL != "" {
						n.authURL = ""
						changed = true
					}
					n.lastError = ""
				}
			}
			if notify.BrowseToURL != nil && *notify.BrowseToURL != "" {
				if n.authURL != *notify.BrowseToURL {
					n.authURL = *notify.BrowseToURL
					changed = true
				}
			}
			if notify.ErrMessage != nil && *notify.ErrMessage != "" {
				n.lastError = *notify.ErrMessage
				changed = true
			}
			if notify.InitialStatus != nil || len(notify.PeersChanged) > 0 || len(notify.PeersRemoved) > 0 {
				changed = true
			}
			n.mu.Unlock()

			if changed {
				n.emitState()
			}
		}
	}
}

func (n *EmbeddedNode) Login(ctx context.Context, params LoginParams) (NodeStatus, error) {
	n.mu.Lock()
	err := n.ensureStartedLocked(params)
	lc := n.lc
	n.mu.Unlock()
	if err != nil {
		return n.Status(ctx), err
	}

	interactive := true
	if params.Interactive != nil {
		interactive = *params.Interactive
	}
	triggeredInteractive := false

	// Wait briefly until we reach Running, receive a BrowseToURL, or settle on NeedsLogin.
	// IMPORTANT: Never call StartLoginInteractive while BackendState is still "Starting" or
	// "NoState", otherwise an already-authenticated node on disk gets forced into a fresh login.
	deadline := time.NewTimer(12 * time.Second)
	defer deadline.Stop()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()

	for {
		status := n.Status(ctx)
		if status.BackendState == "Running" || status.AuthURL != "" {
			n.emitState()
			return status, nil
		}
		if status.BackendState == "NeedsLogin" {
			if !interactive {
				n.emitState()
				return status, nil
			}
			if !triggeredInteractive && strings.TrimSpace(params.AuthKey) == "" && lc != nil {
				triggeredInteractive = true
				if err := lc.StartLoginInteractive(ctx); err != nil {
					n.writer.Log("warn", fmt.Sprintf("StartLoginInteractive: %v", err))
				}
			}
		}
		select {
		case <-ctx.Done():
			return n.Status(context.Background()), ctx.Err()
		case <-deadline.C:
			n.emitState()
			return n.Status(context.Background()), nil
		case <-ticker.C:
		}
	}
}

func (n *EmbeddedNode) Logout(ctx context.Context) (NodeStatus, error) {
	_ = n.expose.Stop()
	n.tunnels.CloseAll()

	n.mu.Lock()
	lc := n.lc
	ts := n.ts
	cancel := n.watchCancel
	n.lc = nil
	n.ts = nil
	n.watchCancel = nil
	n.authURL = ""
	n.backendState = "Stopped"
	n.lastError = ""
	n.mu.Unlock()

	if lc != nil {
		logoutCtx, cancelLogout := context.WithTimeout(ctx, 5*time.Second)
		_ = lc.Logout(logoutCtx)
		cancelLogout()
	}
	if cancel != nil {
		cancel()
	}
	if ts != nil {
		_ = ts.Close()
	}

	status := n.Status(ctx)
	n.emitState()
	return status, nil
}

func (n *EmbeddedNode) Expose(ctx context.Context, params ExposeParams) (ExposeStatus, error) {
	n.mu.Lock()
	ts := n.ts
	lc := n.lc
	n.mu.Unlock()

	if ts == nil || lc == nil {
		return ExposeStatus{}, errors.New("tailscale node is not started; login first")
	}

	status := n.Status(ctx)
	if status.BackendState != "Running" {
		return ExposeStatus{}, fmt.Errorf("tailscale node is not ready (state: %s); complete login first", status.BackendState)
	}

	expStatus, err := n.expose.Start(ts, lc, status.Self, params, n.writer.Log)
	n.emitState()
	return expStatus, err
}

func (n *EmbeddedNode) Unexpose() (ExposeStatus, error) {
	err := n.expose.Stop()
	st := n.expose.Status()
	n.emitState()
	return st, err
}

func (n *EmbeddedNode) Connect(ctx context.Context, params ConnectParams) (TunnelStatus, error) {
	n.mu.Lock()
	ts := n.ts
	n.mu.Unlock()

	if ts == nil {
		return TunnelStatus{}, errors.New("tailscale node is not started; login first")
	}
	status := n.Status(ctx)
	if status.BackendState != "Running" {
		return TunnelStatus{}, fmt.Errorf("tailscale node is not ready (state: %s); complete login first", status.BackendState)
	}

	tun, err := n.tunnels.Connect(ts.Dial, params, n.writer.Log)
	n.emitState()
	return tun, err
}

func (n *EmbeddedNode) Disconnect(id string) error {
	err := n.tunnels.Disconnect(id)
	n.emitState()
	return err
}

func (n *EmbeddedNode) Ping(ctx context.Context, target string) (PingResult, error) {
	n.mu.Lock()
	lc := n.lc
	n.mu.Unlock()
	if lc == nil {
		return PingResult{}, errors.New("tailscale node is not started")
	}

	ip, err := n.resolvePeerIP(ctx, lc, target)
	if err != nil {
		return PingResult{Target: target, Error: err.Error()}, err
	}

	pingCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	res, err := lc.Ping(pingCtx, ip, tailcfg.PingDisco)
	if err != nil {
		return PingResult{Target: target, Error: err.Error()}, err
	}

	out := PingResult{
		Target:         target,
		Direct:         res.Endpoint != "",
		Endpoint:       res.Endpoint,
		DERPRegionCode: res.DERPRegionCode,
		DERPRegionID:   int(res.DERPRegionID),
		LatencyMs:      res.LatencySeconds * 1000.0,
		Error:          res.Err,
	}
	return out, nil
}

func (n *EmbeddedNode) resolvePeerIP(ctx context.Context, lc *local.Client, target string) (netip.Addr, error) {
	trimmed := strings.TrimSpace(target)
	if ip, err := netip.ParseAddr(trimmed); err == nil {
		return ip, nil
	}
	st, err := lc.Status(ctx)
	if err != nil {
		return netip.Addr{}, err
	}
	needle := strings.ToLower(strings.TrimSuffix(trimmed, "."))
	for _, peer := range st.Peer {
		dns := strings.ToLower(strings.TrimSuffix(peer.DNSName, "."))
		host := strings.ToLower(peer.HostName)
		if (dns == needle || host == needle) && len(peer.TailscaleIPs) > 0 {
			return peer.TailscaleIPs[0], nil
		}
	}
	return netip.Addr{}, fmt.Errorf("peer %q not found in tailnet", target)
}

func (n *EmbeddedNode) Status(ctx context.Context) NodeStatus {
	n.mu.Lock()
	ts := n.ts
	lc := n.lc
	hostname := n.hostname
	stateDir := n.stateDir
	controlURL := n.controlURL
	backendState := n.backendState
	authURL := n.authURL
	lastError := n.lastError
	n.mu.Unlock()

	result := NodeStatus{
		Running:      ts != nil,
		BackendState: backendState,
		Hostname:     hostname,
		StateDir:     stateDir,
		ControlURL:   controlURL,
		AuthURL:      authURL,
		Peers:        []PeerInfo{},
		Expose:       n.expose.Status(),
		Tunnels:      n.tunnels.List(),
		LastError:    lastError,
	}

	if lc == nil {
		return result
	}

	statusCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	st, err := lc.Status(statusCtx)
	if err != nil || st == nil {
		return result
	}

	if st.BackendState != "" {
		result.BackendState = st.BackendState
	}
	if st.AuthURL != "" && result.BackendState != "Running" {
		result.AuthURL = st.AuthURL
	}
	if result.BackendState == "Running" {
		result.AuthURL = ""
	}

	certDomains := []string{}
	if ts != nil {
		if domains := ts.CertDomains(); len(domains) > 0 {
			certDomains = domains
		}
	}

	if st.Self != nil {
		ips := make([]string, 0, len(st.Self.TailscaleIPs))
		for _, ip := range st.Self.TailscaleIPs {
			ips = append(ips, ip.String())
		}
		httpsReady := len(certDomains) > 0
		setupURL := ""
		if !httpsReady {
			setupURL = tailscaleDNSSettingsURL
		}
		selfInfo := &SelfInfo{
			ID:                string(st.Self.ID),
			Hostname:          st.Self.HostName,
			DNSName:           strings.TrimSuffix(st.Self.DNSName, "."),
			TailscaleIPs:      ips,
			CertDomains:       certDomains,
			HTTPSCertsEnabled: httpsReady,
			HTTPSSetupURL:     setupURL,
			Online:            st.Self.Online,
		}
		if st.CurrentTailnet != nil {
			selfInfo.TailnetName = st.CurrentTailnet.Name
		}
		if u, ok := st.User[st.Self.UserID]; ok {
			selfInfo.LoginName = u.LoginName
			selfInfo.DisplayName = u.DisplayName
		}
		result.Self = selfInfo
	}

	peers := make([]PeerInfo, 0, len(st.Peer))
	for _, peer := range st.Peer {
		ips := make([]string, 0, len(peer.TailscaleIPs))
		for _, ip := range peer.TailscaleIPs {
			ips = append(ips, ip.String())
		}
		dns := strings.TrimSuffix(peer.DNSName, ".")
		lowerHost := strings.ToLower(peer.HostName)
		isDsh := lowerHost == "dsh" ||
			strings.HasPrefix(lowerHost, "dsh-") ||
			strings.HasSuffix(lowerHost, "-dsh") ||
			strings.Contains(lowerHost, "deepseek")
		if !isDsh && peer.Tags != nil {
			for i := 0; i < peer.Tags.Len(); i++ {
				if strings.Contains(strings.ToLower(peer.Tags.At(i)), "dsh") {
					isDsh = true
					break
				}
			}
		}
		var httpsURL, httpURL string
		if dns != "" {
			httpsURL = "https://" + dns
			httpURL = "http://" + dns
		} else if len(ips) > 0 {
			httpURL = "http://" + ips[0]
		}
		peers = append(peers, PeerInfo{
			ID:             string(peer.ID),
			Hostname:       peer.HostName,
			DNSName:        dns,
			TailscaleIPs:   ips,
			OS:             peer.OS,
			Online:         peer.Online,
			Active:         peer.Active,
			CurAddr:        peer.CurAddr,
			Relay:          peer.Relay,
			IsDshCandidate: isDsh,
			HttpsURL:       httpsURL,
			HttpURL:        httpURL,
		})
	}
	sort.Slice(peers, func(i, j int) bool {
		if peers[i].IsDshCandidate != peers[j].IsDshCandidate {
			return peers[i].IsDshCandidate
		}
		if peers[i].Online != peers[j].Online {
			return peers[i].Online
		}
		return peers[i].Hostname < peers[j].Hostname
	})
	result.Peers = peers

	return result
}

func (n *EmbeddedNode) emitState() {
	status := n.Status(context.Background())
	n.writer.SendEvent("state", status)
}

func (n *EmbeddedNode) Shutdown() {
	_ = n.expose.Stop()
	n.tunnels.CloseAll()

	n.mu.Lock()
	cancel := n.watchCancel
	ts := n.ts
	n.watchCancel = nil
	n.ts = nil
	n.lc = nil
	n.backendState = "Stopped"
	n.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if ts != nil {
		_ = ts.Close()
	}
}
