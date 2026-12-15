package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"tailscale.com/client/local"
)

// Only this JSON endpoint crosses the network. The controller uses stdio RPC,
// never a public or loopback browser proxy.
const rcPath = "/tailscale-rc/v2"
const maxRequest = 256 << 10
const maxResponse = 4 << 20

type RemoteCall struct {
	TargetURL string
	PeerID    string
	Body      string
}
type RemoteResult struct {
	PeerID string          `json:"peerId"`
	Status int             `json:"status"`
	Body   json.RawMessage `json:"body"`
}

func selectPeer(peers []PeerInfo, target, pin string) (PeerInfo, *url.URL, error) {
	u, err := url.Parse(target)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.Port() != "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return PeerInfo{}, nil, errors.New("expected a tailnet peer origin on its default port")
	}
	for _, p := range peers {
		if p.ID == "" || len(p.TailscaleIPs) == 0 || (pin != "" && p.ID != pin) {
			continue
		}
		if strings.EqualFold(u.Hostname(), p.DNSName) {
			return p, u, nil
		}
		for _, ip := range p.TailscaleIPs {
			if ip == u.Hostname() {
				return p, u, nil
			}
		}
	}
	return PeerInfo{}, nil, errors.New("unknown or changed tailnet peer")
}

func peerIdentity(ctx context.Context, lc *local.Client, addr string) (string, error) {
	who, err := lc.WhoIs(ctx, addr)
	if err != nil || who == nil || who.Node == nil || who.Node.StableID == "" {
		return "", errors.New("unverified tailnet peer")
	}
	return string(who.Node.StableID), nil
}

func (n *EmbeddedNode) remoteCall(ctx context.Context, params RemoteCall) (RemoteResult, error) {
	var out RemoteResult
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	n.mu.Lock()
	ts, lc := n.ts, n.lc
	n.mu.Unlock()
	if ts == nil || lc == nil || len(params.Body) > maxRequest {
		return out, errors.New("node unavailable or request too large")
	}
	peer, u, err := selectPeer(n.Status(ctx).Peers, params.TargetURL, params.PeerID)
	if err != nil {
		return out, err
	}
	port := "443"
	if u.Scheme == "http" {
		port = "80"
	}
	dest := net.JoinHostPort(peer.TailscaleIPs[0], port)
	tr := &http.Transport{
		DisableKeepAlives: true, DisableCompression: true, MaxResponseHeaderBytes: 16384,
		TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12},
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			conn, err := ts.Dial(ctx, "tcp", dest)
			if err != nil {
				return nil, err
			}
			// UserDial can fall back to the OS after a netmap change. Fail closed
			// before sending even the HTTP headers on a non-WireGuard connection.
			if _, ok := conn.(*gonet.TCPConn); !ok {
				conn.Close()
				return nil, errors.New("outside tsnet")
			}
			if id, err := peerIdentity(ctx, lc, conn.RemoteAddr().String()); err != nil || id != peer.ID {
				conn.Close()
				return nil, errors.New("peer identity changed")
			}
			return conn, nil
		},
	}
	req, err := http.NewRequestWithContext(ctx, "POST", u.Scheme+"://"+u.Host+rcPath, strings.NewReader(params.Body))
	if err != nil {
		return out, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := tr.RoundTrip(req)
	if err != nil {
		return out, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if err != nil || len(data) > maxResponse || !json.Valid(data) || resp.StatusCode/100 == 3 {
		return out, errors.New("invalid remote response")
	}
	return RemoteResult{peer.ID, resp.StatusCode, data}, nil
}
