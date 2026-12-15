package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestSanitizeHostname(t *testing.T) {
	cases := map[string]string{
		"DSH_MacBook.local": "dsh-macbook-local",
		"  ---My Node--- ":  "my-node",
		"":                  "dsh-node",
		"@@@":               "dsh-node",
	}
	for in, want := range cases {
		if got := sanitizeHostname(in); got != want {
			t.Fatalf("sanitizeHostname(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestParseLoopbackTarget(t *testing.T) {
	valid := []string{
		"http://127.0.0.1:3080",
		"http://localhost:3080",
		"http://[::1]:3080",
		"https://127.0.0.1:3443",
	}
	for _, raw := range valid {
		if _, err := parseLoopbackTarget(raw); err != nil {
			t.Fatalf("expected %q to be valid loopback target, got error: %v", raw, err)
		}
	}

	invalid := []string{
		"",
		"ftp://127.0.0.1:3080",
		"http://192.168.1.10:3080",
		"https://example.com",
		"http://100.64.0.1:3080",
	}
	for _, raw := range invalid {
		if _, err := parseLoopbackTarget(raw); err == nil {
			t.Fatalf("expected %q to be rejected as non-loopback/invalid", raw)
		}
	}
}

func TestServerReverseProxyFenceAndRewrite(t *testing.T) {
	var receivedHost, receivedOrigin, receivedProto string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedHost = r.Host
		receivedOrigin = r.Header.Get("Origin")
		receivedProto = r.Header.Get("X-Forwarded-Proto")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok-from-dsh"))
	}))
	defer upstream.Close()

	targetURL, _ := url.Parse(upstream.URL)
	allowed := buildAllowedHosts(&SelfInfo{
		Hostname:     "dsh-mac",
		DNSName:      "dsh-mac.tail1234.ts.net.",
		CertDomains:  []string{"dsh-mac.tail1234.ts.net"},
		TailscaleIPs: []string{"100.64.1.2"},
	})
	handler := buildDshReverseProxy(targetURL, allowed, "https", "", nil)

	// 1. Cross-site request must be rejected with 403
	reqCross := httptest.NewRequest("GET", "https://dsh-mac.tail1234.ts.net/api/test", nil)
	reqCross.Host = "dsh-mac.tail1234.ts.net"
	reqCross.Header.Set("Sec-Fetch-Site", "cross-site")
	recCross := httptest.NewRecorder()
	handler.ServeHTTP(recCross, reqCross)
	if recCross.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-site request, got %d", recCross.Code)
	}

	// 2. Untrusted Origin must be rejected with 403
	reqBadOrigin := httptest.NewRequest("POST", "https://dsh-mac.tail1234.ts.net/api/test", nil)
	reqBadOrigin.Host = "dsh-mac.tail1234.ts.net"
	reqBadOrigin.Header.Set("Origin", "https://evil.example.com")
	recBadOrigin := httptest.NewRecorder()
	handler.ServeHTTP(recBadOrigin, reqBadOrigin)
	if recBadOrigin.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for untrusted origin, got %d", recBadOrigin.Code)
	}

	// 3. Trusted Tailscale Origin must be rewritten to local loopback authority
	reqOK := httptest.NewRequest("GET", "https://dsh-mac.tail1234.ts.net/api/test", nil)
	reqOK.Host = "dsh-mac.tail1234.ts.net"
	reqOK.Header.Set("Origin", "https://dsh-mac.tail1234.ts.net")
	reqOK.Header.Set("Sec-Fetch-Site", "same-origin")
	recOK := httptest.NewRecorder()
	handler.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("expected 200 for trusted tailscale request, got %d (%s)", recOK.Code, recOK.Body.String())
	}
	if receivedHost != targetURL.Host {
		t.Fatalf("expected rewritten Host=%q, got %q", targetURL.Host, receivedHost)
	}
	if receivedOrigin != upstream.URL {
		t.Fatalf("expected rewritten Origin=%q, got %q", upstream.URL, receivedOrigin)
	}
	if receivedProto != "https" {
		t.Fatalf("expected X-Forwarded-Proto=https, got %q", receivedProto)
	}
}

func TestServerReverseProxyPairingCodeGate(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("secret-dsh"))
	}))
	defer upstream.Close()

	targetURL, _ := url.Parse(upstream.URL)
	allowed := buildAllowedHosts(&SelfInfo{
		Hostname:    "dsh-mac",
		DNSName:     "dsh-mac.tail1234.ts.net.",
		CertDomains: []string{"dsh-mac.tail1234.ts.net"},
	})
	handler := buildDshReverseProxy(targetURL, allowed, "https", "PAIR-9F2A", nil)

	// 1. Missing pairing code -> 401
	reqNoCode := httptest.NewRequest("GET", "https://dsh-mac.tail1234.ts.net/", nil)
	reqNoCode.Host = "dsh-mac.tail1234.ts.net"
	recNoCode := httptest.NewRecorder()
	handler.ServeHTTP(recNoCode, reqNoCode)
	if recNoCode.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without pairing code, got %d", recNoCode.Code)
	}

	// 2. Wrong pairing code -> 401
	reqWrong := httptest.NewRequest("GET", "https://dsh-mac.tail1234.ts.net/?token=WRONG", nil)
	reqWrong.Host = "dsh-mac.tail1234.ts.net"
	recWrong := httptest.NewRecorder()
	handler.ServeHTTP(recWrong, reqWrong)
	if recWrong.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong pairing code, got %d", recWrong.Code)
	}

	// 3. Valid ?token= pairing code -> 200 and sets HttpOnly cookie
	reqValid := httptest.NewRequest("GET", "https://dsh-mac.tail1234.ts.net/?token=PAIR-9F2A", nil)
	reqValid.Host = "dsh-mac.tail1234.ts.net"
	recValid := httptest.NewRecorder()
	handler.ServeHTTP(recValid, reqValid)
	if recValid.Code != http.StatusOK {
		t.Fatalf("expected 200 with valid pairing code, got %d", recValid.Code)
	}
	cookies := recValid.Result().Cookies()
	if len(cookies) == 0 || cookies[0].Name != pairingCookieName || !cookies[0].HttpOnly {
		t.Fatalf("expected HttpOnly %s cookie to be issued, got %+v", pairingCookieName, cookies)
	}

	// 4. Subsequent request carrying only the issued cookie -> 200
	reqCookie := httptest.NewRequest("GET", "https://dsh-mac.tail1234.ts.net/api/status", nil)
	reqCookie.Host = "dsh-mac.tail1234.ts.net"
	reqCookie.AddCookie(cookies[0])
	recCookie := httptest.NewRecorder()
	handler.ServeHTTP(recCookie, reqCookie)
	if recCookie.Code != http.StatusOK {
		t.Fatalf("expected 200 with issued pairing cookie, got %d", recCookie.Code)
	}
}

func TestClientTunnelEndToEndWithCustomDialer(t *testing.T) {
	// Simulated remote DSH server reachable ONLY via custom tsnet dialer (no OS DNS/TUN).
	var gotHost, gotOrigin, gotPairingHeader string
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHost = r.Host
		gotOrigin = r.Header.Get("Origin")
		gotPairingHeader = r.Header.Get("X-DSH-Pairing-Code")
		w.Header().Add("Set-Cookie", "dsh_session=abc; Path=/; Domain=dsh-remote.tail.ts.net; HttpOnly")
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "http://dsh-remote.tail.ts.net/dashboard", http.StatusFound)
			return
		}
		_, _ = w.Write([]byte("hello-p2p"))
	}))
	defer remote.Close()

	remoteAddr := remote.Listener.Addr().String()
	dialedTarget := ""
	fakeTsnetDial := func(ctx context.Context, network, addr string) (net.Conn, error) {
		dialedTarget = addr
		var d net.Dialer
		return d.DialContext(ctx, network, remoteAddr)
	}

	mgr := NewTunnelManager()
	defer mgr.CloseAll()

	tun, err := mgr.Connect(fakeTsnetDial, ConnectParams{
		TargetURL:   "http://dsh-remote.tail.ts.net",
		LocalPort:   0,
		PairingCode: "TUN-SECRET-1",
	}, nil)
	if err != nil {
		t.Fatalf("Connect failed: %v", err)
	}
	if !strings.HasPrefix(tun.LocalURL, "http://127.0.0.1:") {
		t.Fatalf("unexpected localUrl: %s", tun.LocalURL)
	}

	// Send request through local loopback tunnel
	client := &http.Client{
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	req, _ := http.NewRequest("GET", tun.LocalURL+"/api/ping", nil)
	req.Header.Set("Origin", tun.LocalURL)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("tunnel HTTP request failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	if string(body) != "hello-p2p" {
		t.Fatalf("unexpected body %q", string(body))
	}
	if dialedTarget != "dsh-remote.tail.ts.net:80" {
		t.Fatalf("expected tsnet dialer to receive dsh-remote.tail.ts.net:80, got %q", dialedTarget)
	}
	if gotHost != "dsh-remote.tail.ts.net" {
		t.Fatalf("expected remote Host=dsh-remote.tail.ts.net, got %q", gotHost)
	}
	if gotOrigin != "http://dsh-remote.tail.ts.net" {
		t.Fatalf("expected rewritten remote Origin=http://dsh-remote.tail.ts.net, got %q", gotOrigin)
	}
	if gotPairingHeader != "TUN-SECRET-1" {
		t.Fatalf("expected X-DSH-Pairing-Code=TUN-SECRET-1, got %q", gotPairingHeader)
	}
	if cookie := resp.Header.Get("Set-Cookie"); strings.Contains(strings.ToLower(cookie), "domain=") {
		t.Fatalf("expected Domain= stripped from Set-Cookie, got %q", cookie)
	}

	// Verify redirect Location rewriting back to local loopback URL
	respRedir, err := client.Get(tun.LocalURL + "/redirect")
	if err != nil {
		t.Fatalf("redirect test failed: %v", err)
	}
	_ = respRedir.Body.Close()
	if loc := respRedir.Header.Get("Location"); loc != tun.LocalURL+"/dashboard" {
		t.Fatalf("expected rewritten Location=%q, got %q", tun.LocalURL+"/dashboard", loc)
	}

	// Disconnect and verify tunnel list is empty
	if err := mgr.Disconnect(tun.ID); err != nil {
		t.Fatalf("Disconnect failed: %v", err)
	}
	if len(mgr.List()) != 0 {
		t.Fatalf("expected 0 active tunnels after Disconnect")
	}
}
