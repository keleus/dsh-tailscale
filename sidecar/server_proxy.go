package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
)

const tailscaleDNSSettingsURL = "https://login.tailscale.com/admin/dns"
const pairingCookieName = "dsh_ts_pair"

// ServerProxy exposes the local DSH HTTP/WebSocket server onto the Tailscale tailnet
// via tsnet's userspace network stack (ListenTLS :443 when HTTPS certs are enabled,
// falling back cleanly to HTTP :80 otherwise).
type ServerProxy struct {
	mu           sync.Mutex
	listener     net.Listener
	redirectLn   net.Listener
	server       *http.Server
	redirectSrv  *http.Server
	status       ExposeStatus
	allowedHosts map[string]struct{}
}

func NewServerProxy() *ServerProxy {
	return &ServerProxy{
		allowedHosts: make(map[string]struct{}),
	}
}

func (p *ServerProxy) Status() ExposeStatus {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.status
}

func (p *ServerProxy) Stop() error {
	p.mu.Lock()
	srv := p.server
	ln := p.listener
	rsrv := p.redirectSrv
	rln := p.redirectLn
	p.server = nil
	p.listener = nil
	p.redirectSrv = nil
	p.redirectLn = nil
	p.status = ExposeStatus{}
	p.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	var errs []error
	if srv != nil {
		if err := srv.Shutdown(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errs = append(errs, err)
		}
	}
	if ln != nil {
		_ = ln.Close()
	}
	if rsrv != nil {
		_ = rsrv.Shutdown(ctx)
	}
	if rln != nil {
		_ = rln.Close()
	}
	return errors.Join(errs...)
}

type tsListenerProvider interface {
	Listen(network, addr string) (net.Listener, error)
	ListenTLS(network, addr string) (net.Listener, error)
	CertDomains() []string
}

func (p *ServerProxy) Start(
	ts tsListenerProvider,
	lc *local.Client,
	self *SelfInfo,
	params ExposeParams,
	logFn func(level, msg string),
) (ExposeStatus, error) {
	if err := p.Stop(); err != nil && logFn != nil {
		logFn("warn", fmt.Sprintf("previous expose stop warning: %v", err))
	}

	targetURL, err := parseLoopbackTarget(params.TargetURL)
	if err != nil {
		return ExposeStatus{Active: false, Error: err.Error()}, err
	}

	allowedHosts := buildAllowedHosts(self)
	certDomains := ts.CertDomains()

	var (
		ln           net.Listener
		redirectLn   net.Listener
		scheme       string
		publicHost   string
		httpsEnabled bool
		httpsNotice  string
	)

	if params.PreferHTTPS && len(certDomains) > 0 {
		tlsLn, tlsErr := ts.ListenTLS("tcp", ":443")
		if tlsErr == nil {
			ln = tlsLn
			scheme = "https"
			publicHost = strings.TrimSuffix(certDomains[0], ".")
			httpsEnabled = true
			// Best-effort :80 -> https redirect
			if httpLn, rErr := ts.Listen("tcp", ":80"); rErr == nil {
				redirectLn = httpLn
			}
		} else {
			httpsNotice = fmt.Sprintf("HTTPS listener failed (%v); falling back to HTTP :80", tlsErr)
			if logFn != nil {
				logFn("warn", httpsNotice)
			}
		}
	} else if params.PreferHTTPS && len(certDomains) == 0 {
		httpsNotice = "Tailscale HTTPS encryption is not enabled on this tailnet yet (free feature on Tailscale). Open Tailscale Admin Console -> DNS to enable MagicDNS and HTTPS Certificates; currently serving HTTP :80 inside tailnet."
	}

	if ln == nil {
		httpLn, httpErr := ts.Listen("tcp", ":80")
		if httpErr != nil {
			errStatus := ExposeStatus{
				Active:        false,
				TargetURL:     targetURL.String(),
				HTTPSNotice:   httpsNotice,
				HTTPSSetupURL: tailscaleDNSSettingsURL,
				Error:         fmt.Sprintf("failed to listen on tailnet :80: %v", httpErr),
			}
			p.mu.Lock()
			p.status = errStatus
			p.mu.Unlock()
			return errStatus, httpErr
		}
		ln = httpLn
		scheme = "http"
		publicHost = preferredHost(self)
		httpsEnabled = false
	}

	publicURL := fmt.Sprintf("%s://%s", scheme, publicHost)
	pairingCode := strings.TrimSpace(params.PairingCode)
	handler := buildDshReverseProxy(targetURL, allowedHosts, scheme, pairingCode, lc)

	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 30 * time.Second,
	}

	var redirectSrv *http.Server
	if redirectLn != nil {
		targetHTTPS := publicURL
		redirectSrv = &http.Server{
			ReadHeaderTimeout: 10 * time.Second,
			Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				dest := targetHTTPS + r.URL.RequestURI()
				http.Redirect(w, r, dest, http.StatusMovedPermanently)
			}),
		}
		go func() {
			_ = redirectSrv.Serve(redirectLn)
		}()
	}

	setupURL := ""
	if !httpsEnabled {
		setupURL = tailscaleDNSSettingsURL
	}

	status := ExposeStatus{
		Active:              true,
		TargetURL:           targetURL.String(),
		PublicURL:           publicURL,
		Scheme:              scheme,
		HTTPSEnabled:        httpsEnabled,
		HTTPSNotice:         httpsNotice,
		HTTPSSetupURL:       setupURL,
		PairingCodeRequired: pairingCode != "",
	}

	p.mu.Lock()
	p.listener = ln
	p.redirectLn = redirectLn
	p.server = srv
	p.redirectSrv = redirectSrv
	p.allowedHosts = allowedHosts
	p.status = status
	p.mu.Unlock()

	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			if logFn != nil {
				logFn("error", fmt.Sprintf("tailscale expose server stopped: %v", err))
			}
			p.mu.Lock()
			if p.server == srv {
				p.status.Active = false
				p.status.Error = err.Error()
			}
			p.mu.Unlock()
		}
	}()

	return status, nil
}

func parseLoopbackTarget(raw string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("targetUrl is required")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("invalid targetUrl %q: %w", raw, err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("targetUrl scheme must be http or https, got %q", u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return nil, fmt.Errorf("targetUrl %q has no host", raw)
	}
	if !isLoopbackHost(host) {
		return nil, fmt.Errorf("targetUrl host %q must be a loopback address (127.0.0.1, localhost, or ::1) to prevent SSRF", host)
	}
	return u, nil
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func buildAllowedHosts(self *SelfInfo) map[string]struct{} {
	allowed := make(map[string]struct{})
	if self == nil {
		return allowed
	}
	add := func(h string) {
		h = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(h), "."))
		if h != "" {
			allowed[h] = struct{}{}
		}
	}
	add(self.Hostname)
	add(self.DNSName)
	for _, ip := range self.TailscaleIPs {
		add(ip)
	}
	for _, domain := range self.CertDomains {
		add(domain)
	}
	return allowed
}

func preferredHost(self *SelfInfo) string {
	if self == nil {
		return "localhost"
	}
	if len(self.CertDomains) > 0 {
		return strings.TrimSuffix(self.CertDomains[0], ".")
	}
	if self.DNSName != "" {
		return strings.TrimSuffix(self.DNSName, ".")
	}
	if len(self.TailscaleIPs) > 0 {
		return self.TailscaleIPs[0]
	}
	return self.Hostname
}

// buildDshReverseProxy creates an HTTP/WebSocket/SSE reverse proxy that preserves DSH's
// cross-site/origin security fence while rewriting validated Tailscale Host & Origin headers
// to the local loopback DSH authority so DSH accepts requests without requiring manual trustedHosts edits.
// When pairingCode is non-empty, incoming requests must present a matching pairing code via
// `?pairingCode=...`, `X-DSH-Pairing-Code` header, or an already-issued HttpOnly session cookie.
func buildDshReverseProxy(
	target *url.URL,
	allowedHosts map[string]struct{},
	publicScheme string,
	pairingCode string,
	lc *local.Client,
) http.Handler {
	expectedCookieVal := pairingCookieDigest(pairingCode)
	proxy := &httputil.ReverseProxy{
		FlushInterval: -1, // Immediate flush for SSE and streaming RPC responses
		Transport: &http.Transport{
			Proxy: nil, // Never route loopback proxy traffic through system HTTP proxies
			DialContext: (&net.Dialer{
				Timeout:   10 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			TLSClientConfig: &tls.Config{
				MinVersion: tls.VersionTLS12,
			},
			ForceAttemptHTTP2:     false, // Keep HTTP/1.1 cleanly compatible with WebSocket upgrades
			MaxIdleConns:          64,
			IdleConnTimeout:       90 * time.Second,
			ResponseHeaderTimeout: 0, // Allow long-lived SSE streams
		},
		Rewrite: func(pr *httputil.ProxyRequest) {
			inHost := pr.In.Host
			pr.SetURL(target)
			pr.Out.Host = target.Host
			pr.Out.Header.Set("X-Forwarded-Host", inHost)
			pr.Out.Header.Set("X-Forwarded-Proto", publicScheme)

			// Rewrite validated Origin to match the local DSH target authority so
			// DSH's same-authority Origin fence passes for legitimate Tailscale origins.
			if origin := pr.In.Header.Get("Origin"); origin != "" {
				pr.Out.Header.Set("Origin", fmt.Sprintf("%s://%s", target.Scheme, target.Host))
			}

			// Optionally attach Tailscale peer identity headers via WhoIs.
			if lc != nil && pr.In.RemoteAddr != "" {
				whoCtx, cancel := context.WithTimeout(pr.In.Context(), 500*time.Millisecond)
				defer cancel()
				if who, err := lc.WhoIs(whoCtx, pr.In.RemoteAddr); err == nil && who != nil {
					if who.UserProfile != nil && who.UserProfile.LoginName != "" {
						pr.Out.Header.Set("X-Tailscale-User-Login", who.UserProfile.LoginName)
					}
					if who.Node != nil && who.Node.ComputedName != "" {
						pr.Out.Header.Set("X-Tailscale-Node", who.Node.ComputedName)
					}
				}
			}
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			http.Error(w, fmt.Sprintf("dsh-tailscale upstream error: %v", err), http.StatusBadGateway)
		},
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Enforce DSH's cross-site fence before rewriting Origin/Host.
		if strings.EqualFold(r.Header.Get("Sec-Fetch-Site"), "cross-site") {
			http.Error(w, "forbidden: cross-site request rejected", http.StatusForbidden)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			if !isAllowedOrigin(origin, r.Host, allowedHosts) {
				http.Error(w, "forbidden: untrusted origin", http.StatusForbidden)
				return
			}
		}

		// Optional pairing code gate
		if pairingCode != "" {
			if !checkOrIssuePairingCookie(w, r, pairingCode, expectedCookieVal, publicScheme == "https") {
				w.Header().Set("Cache-Control", "no-store")
				http.Error(w, "unauthorized: valid pairing code required", http.StatusUnauthorized)
				return
			}
		}

		proxy.ServeHTTP(w, r)
	})
}

func pairingCookieDigest(code string) string {
	if code == "" {
		return ""
	}
	mac := hmac.New(sha256.New, []byte("dsh-tailscale-pairing-v1"))
	mac.Write([]byte(code))
	return hex.EncodeToString(mac.Sum(nil))
}

func constantTimeEqual(a, b string) bool {
	if len(a) == 0 || len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func checkOrIssuePairingCookie(
	w http.ResponseWriter,
	r *http.Request,
	expectedCode string,
	expectedDigest string,
	secure bool,
) bool {
	if c, err := r.Cookie(pairingCookieName); err == nil && constantTimeEqual(c.Value, expectedDigest) {
		return true
	}

	provided := strings.TrimSpace(r.Header.Get("X-DSH-Pairing-Code"))
	if provided == "" {
		q := r.URL.Query()
		if v := strings.TrimSpace(q.Get("pairingCode")); v != "" {
			provided = v
		} else if v := strings.TrimSpace(q.Get("code")); v != "" {
			provided = v
		} else if v := strings.TrimSpace(q.Get("token")); v != "" {
			provided = v
		}
	}

	if !constantTimeEqual(provided, expectedCode) {
		return false
	}

	http.SetCookie(w, &http.Cookie{
		Name:     pairingCookieName,
		Value:    expectedDigest,
		Path:     "/",
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   86400 * 30,
	})
	return true
}

func isAllowedOrigin(origin string, reqHost string, allowedHosts map[string]struct{}) bool {
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	originHost := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if originHost == "" {
		return false
	}

	reqHostname := stripPort(reqHost)
	if reqHostname != "" && strings.EqualFold(originHost, reqHostname) {
		return true
	}
	if _, ok := allowedHosts[originHost]; ok {
		return true
	}
	return false
}

func stripPort(hostport string) string {
	if hostport == "" {
		return ""
	}
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		return strings.ToLower(strings.TrimSuffix(h, "."))
	}
	return strings.ToLower(strings.TrimSuffix(strings.Trim(hostport, "[]"), "."))
}
