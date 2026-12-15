package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
)

const tailscaleDNSSettingsURL = "https://login.tailscale.com/admin/dns"

type ServerProxy struct {
	mu     sync.Mutex
	server *http.Server
	status ExposeStatus
}

func NewServerProxy() *ServerProxy { return &ServerProxy{} }

func (p *ServerProxy) Status() ExposeStatus {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.status
}
func (p *ServerProxy) Stop() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.status = ExposeStatus{}
	if p.server == nil {
		return nil
	}
	srv := p.server
	p.server = nil
	// No upgrades or long-lived streams are accepted. Terminate active requests.
	return srv.Close()
}

type tsListenerProvider interface {
	Listen(network, addr string) (net.Listener, error)
	ListenTLS(network, addr string) (net.Listener, error)
	CertDomains() []string
}

func parseLoopbackTarget(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("private remote control listener required")
	}
	return u, nil
}

func (p *ServerProxy) Start(ts tsListenerProvider, lc *local.Client, self *SelfInfo, params ExposeParams, logFn func(string, string)) (ExposeStatus, error) {
	if err := p.Stop(); err != nil {
		return ExposeStatus{}, err
	}
	target, err := parseLoopbackTarget(params.TargetURL)
	if err != nil {
		return ExposeStatus{}, err
	}
	if self == nil || lc == nil || len(params.BridgeKey) < 43 {
		return ExposeStatus{}, errors.New("missing trusted bridge")
	}
	hosts := map[string]bool{}
	for _, h := range append([]string{self.DNSName}, self.TailscaleIPs...) {
		if h != "" {
			if strings.Contains(h, ":") {
				h = "[" + h + "]"
			}
			hosts[strings.ToLower(h)] = true
		}
	}
	host := self.DNSName
	if host == "" && len(self.TailscaleIPs) > 0 {
		host = self.TailscaleIPs[0]
		if strings.Contains(host, ":") {
			host = "[" + host + "]"
		}
	}
	if host == "" {
		return ExposeStatus{}, errors.New("missing tailnet address")
	}
	var ln net.Listener
	scheme := "http"
	if params.PreferHTTPS {
		domains := ts.CertDomains()
		if len(domains) == 0 {
			return ExposeStatus{}, errors.New("enable Tailscale HTTPS certificates or explicitly select WireGuard only")
		}
		host = strings.TrimSuffix(domains[0], ".")
		hosts[strings.ToLower(host)] = true
		scheme = "https"
		ln, err = ts.ListenTLS("tcp", ":443")
	} else {
		ln, err = ts.Listen("tcp", ":80")
	}
	if err != nil {
		return ExposeStatus{}, err
	}
	handler := bridgeHandler(target, hosts, params.BridgeKey, func(ctx context.Context, addr string) (string, error) { return peerIdentity(ctx, lc, addr) })
	srv := &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 25 * time.Second, IdleTimeout: 10 * time.Second, MaxHeaderBytes: 16384}
	status := ExposeStatus{Active: true, PublicURL: scheme + "://" + host, Scheme: scheme, HTTPSEnabled: params.PreferHTTPS, PairingCodeRequired: params.PairingCodeRequired}
	p.mu.Lock()
	p.server = srv
	p.status = status
	p.mu.Unlock()
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			p.mu.Lock()
			if p.server == srv {
				p.status = ExposeStatus{}
			}
			p.mu.Unlock()
			if logFn != nil {
				logFn("error", "remote listener stopped")
			}
		}
	}()
	return status, nil
}

func bridgeHandler(target *url.URL, hosts map[string]bool, key string, identity func(context.Context, string) (string, error)) http.Handler {
	slots := make(chan struct{}, 32)
	transport := &http.Transport{DisableKeepAlives: true, DisableCompression: true}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		deny := func(code int) { w.WriteHeader(code); fmt.Fprint(w, `{"ok":false,"error":"remote request refused"}`) }
		if r.Method != "POST" || r.RequestURI != rcPath || !hosts[strings.ToLower(r.Host)] || r.Header.Get("Content-Type") != "application/json" || r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != "" || r.Header.Get("Upgrade") != "" {
			deny(403)
			return
		}
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			deny(429)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		id, err := identity(ctx, r.RemoteAddr)
		if err != nil || id == "" {
			deny(403)
			return
		}
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequest))
		if err != nil || !json.Valid(data) {
			deny(400)
			return
		}
		// Build a fresh request, never forward cookies, authorization, client identity or routing headers.
		req, err := http.NewRequestWithContext(ctx, "POST", target.String()+rcPath, strings.NewReader(string(data)))
		if err != nil {
			deny(500)
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-DSH-Bridge", key)
		req.Header.Set("X-DSH-Peer", id)
		resp, err := transport.RoundTrip(req)
		if err != nil {
			deny(502)
			return
		}
		defer resp.Body.Close()
		out, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
		if err != nil || len(out) > maxResponse || !json.Valid(out) {
			deny(502)
			return
		}
		w.WriteHeader(resp.StatusCode)
		w.Write(out)
	})
}
