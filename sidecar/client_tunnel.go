package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
)

type dialContextFunc func(ctx context.Context, network, addr string) (net.Conn, error)

type activeTunnel struct {
	status   TunnelStatus
	listener net.Listener
	server   *http.Server
}

// TunnelManager manages client-side local loopback listeners (127.0.0.1:<port>)
// that forward HTTP, SSE, and WebSocket traffic directly through tsnet.Server.Dial.
// Neither machine requires a system Tailscale VPN, virtual NIC, or OS DNS modification.
type TunnelManager struct {
	mu      sync.Mutex
	tunnels map[string]*activeTunnel
}

func NewTunnelManager() *TunnelManager {
	return &TunnelManager{
		tunnels: make(map[string]*activeTunnel),
	}
}

func (m *TunnelManager) List() []TunnelStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]TunnelStatus, 0, len(m.tunnels))
	for _, t := range m.tunnels {
		out = append(out, t.status)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt < out[j].CreatedAt
	})
	return out
}

func (m *TunnelManager) Connect(dial dialContextFunc, params ConnectParams, logFn func(level, msg string)) (TunnelStatus, error) {
	targetURL, err := parseRemoteTarget(params.TargetURL)
	if err != nil {
		return TunnelStatus{}, err
	}

	id := strings.TrimSpace(params.ID)
	if id == "" {
		id = randomID()
	}

	// If an existing tunnel with the same ID or same target already exists, close/reuse cleanly.
	m.mu.Lock()
	if existing, ok := m.tunnels[id]; ok {
		m.mu.Unlock()
		_ = m.Disconnect(existing.status.ID)
	} else {
		for _, existing := range m.tunnels {
			if existing.status.TargetURL == targetURL.String() && params.LocalPort == 0 {
				st := existing.status
				m.mu.Unlock()
				return st, nil
			}
		}
		m.mu.Unlock()
	}

	bindAddr := fmt.Sprintf("127.0.0.1:%d", params.LocalPort)
	ln, err := net.Listen("tcp", bindAddr)
	if err != nil {
		return TunnelStatus{}, fmt.Errorf("failed to bind local loopback tunnel on %s: %w", bindAddr, err)
	}

	tcpAddr := ln.Addr().(*net.TCPAddr)
	localURL := fmt.Sprintf("http://127.0.0.1:%d", tcpAddr.Port)

	proxy := buildClientTunnelProxy(targetURL, localURL, dial, params.InsecureSkipVerify, strings.TrimSpace(params.PairingCode), func(proxyErr error) {
		m.mu.Lock()
		if t, ok := m.tunnels[id]; ok {
			t.status.LastError = proxyErr.Error()
		}
		m.mu.Unlock()
		if logFn != nil {
			logFn("warn", fmt.Sprintf("tunnel %s (%s) error: %v", id, targetURL.String(), proxyErr))
		}
	})

	srv := &http.Server{
		Handler:           proxy,
		ReadHeaderTimeout: 30 * time.Second,
	}

	status := TunnelStatus{
		ID:        id,
		TargetURL: targetURL.String(),
		LocalURL:  localURL,
		LocalPort: tcpAddr.Port,
		CreatedAt: time.Now().UTC().Format(time.RFC3339),
	}

	tunnel := &activeTunnel{
		status:   status,
		listener: ln,
		server:   srv,
	}

	m.mu.Lock()
	m.tunnels[id] = tunnel
	m.mu.Unlock()

	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			m.mu.Lock()
			if cur, ok := m.tunnels[id]; ok && cur == tunnel {
				cur.status.LastError = err.Error()
			}
			m.mu.Unlock()
			if logFn != nil {
				logFn("error", fmt.Sprintf("client tunnel %s stopped: %v", id, err))
			}
		}
	}()

	return status, nil
}

func (m *TunnelManager) Disconnect(id string) error {
	m.mu.Lock()
	t, ok := m.tunnels[id]
	if ok {
		delete(m.tunnels, id)
	}
	m.mu.Unlock()

	if !ok {
		return fmt.Errorf("tunnel %q not found", id)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err := t.server.Shutdown(ctx)
	_ = t.listener.Close()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (m *TunnelManager) CloseAll() {
	m.mu.Lock()
	all := make([]*activeTunnel, 0, len(m.tunnels))
	for _, t := range m.tunnels {
		all = append(all, t)
	}
	m.tunnels = make(map[string]*activeTunnel)
	m.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for _, t := range all {
		_ = t.server.Shutdown(ctx)
		_ = t.listener.Close()
	}
}

func parseRemoteTarget(raw string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("targetUrl is required")
	}
	if !strings.Contains(trimmed, "://") {
		trimmed = "https://" + trimmed
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("invalid targetUrl %q: %w", raw, err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("targetUrl scheme must be http or https, got %q", u.Scheme)
	}
	if u.Hostname() == "" {
		return nil, fmt.Errorf("targetUrl %q has no hostname", raw)
	}
	return u, nil
}

func buildClientTunnelProxy(
	target *url.URL,
	localOrigin string,
	dial dialContextFunc,
	insecureSkipVerify bool,
	pairingCode string,
	onErr func(error),
) http.Handler {
	transport := &http.Transport{
		Proxy:       nil, // Always dial directly through tsnet userspace stack
		DialContext: dial,
		TLSClientConfig: &tls.Config{
			MinVersion:         tls.VersionTLS12,
			ServerName:         target.Hostname(),
			InsecureSkipVerify: insecureSkipVerify, //nolint:gosec // explicit opt-in for self-signed dev servers
		},
		ForceAttemptHTTP2:     false, // Preserve clean HTTP/1.1 WebSocket Upgrade semantics
		MaxIdleConns:          32,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 0, // Allow SSE streaming
	}

	targetOrigin := fmt.Sprintf("%s://%s", target.Scheme, target.Host)

	return &httputil.ReverseProxy{
		FlushInterval: -1,
		Transport:     transport,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.Host = target.Host
			if pairingCode != "" && pr.Out.Header.Get("X-DSH-Pairing-Code") == "" {
				pr.Out.Header.Set("X-DSH-Pairing-Code", pairingCode)
			}
			// Rewrite local loopback Origin -> remote Tailscale target Origin so remote DSH accepts it.
			if origin := pr.In.Header.Get("Origin"); origin != "" {
				if strings.EqualFold(origin, localOrigin) {
					pr.Out.Header.Set("Origin", targetOrigin)
				}
			}
			if referer := pr.In.Header.Get("Referer"); referer != "" && strings.HasPrefix(referer, localOrigin) {
				pr.Out.Header.Set("Referer", targetOrigin+strings.TrimPrefix(referer, localOrigin))
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			// Rewrite redirects targeting the remote origin back to our local loopback tunnel.
			if loc := resp.Header.Get("Location"); loc != "" && strings.HasPrefix(loc, targetOrigin) {
				resp.Header.Set("Location", localOrigin+strings.TrimPrefix(loc, targetOrigin))
			}
			// Strip Domain= from Set-Cookie so cookies bind cleanly to 127.0.0.1:<localPort>.
			if cookies := resp.Header.Values("Set-Cookie"); len(cookies) > 0 {
				rewritten := make([]string, 0, len(cookies))
				for _, c := range cookies {
					rewritten = append(rewritten, stripCookieDomain(c))
				}
				resp.Header["Set-Cookie"] = rewritten
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if onErr != nil {
				onErr(err)
			}
			http.Error(w, fmt.Sprintf("dsh-tailscale P2P dial error (%s): %v", target.String(), err), http.StatusBadGateway)
		},
	}
}

func stripCookieDomain(raw string) string {
	parts := strings.Split(raw, ";")
	kept := make([]string, 0, len(parts))
	for i, part := range parts {
		trimmed := strings.TrimSpace(part)
		if i > 0 && strings.HasPrefix(strings.ToLower(trimmed), "domain=") {
			continue
		}
		kept = append(kept, part)
	}
	return strings.Join(kept, ";")
}

func randomID() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return "tun-" + hex.EncodeToString(b[:])
}
