package main

import (
	"context"
	"errors"

	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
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

func TestLoopbackOnly(t *testing.T) {
	if _, err := parseLoopbackTarget("http://127.0.0.1:31234"); err != nil {
		t.Fatal(err)
	}
	for _, raw := range []string{"", "http://localhost:3000", "https://example.com", "http://127.0.0.1:3000/api", "http://127.0.0.1:3080?token=x", "http://192.168.1.1:8080"} {
		if _, err := parseLoopbackTarget(raw); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}

func TestPinnedPeer(t *testing.T) {
	peers := []PeerInfo{{ID: "node-a", DNSName: "unit.test", TailscaleIPs: []string{"100.64.1.2"}}}
	for _, target := range []string{"https://unit.test", "http://100.64.1.2"} {
		if _, _, err := selectPeer(peers, target, "node-a"); err != nil {
			t.Fatal(err)
		}
		if _, _, err := selectPeer(peers, target, "node-b"); err == nil {
			t.Fatal("pin ignored")
		}
	}
	for _, target := range []string{"https://elsewhere.test", "http://127.0.0.1", "http://unit.test:9999", "https://unit.test/other", "http://user@unit.test", "http://unit.test?token=x"} {
		if _, _, err := selectPeer(peers, target, ""); err == nil {
			t.Errorf("accepted %s", target)
		}
	}
}

func TestPrivateBridge(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-DSH-Bridge") != "internal" || r.Header.Get("X-DSH-Peer") != "verified" || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" || r.URL.Path != rcPath {
			t.Error("unexpected forwarding")
		}
		w.Header().Set("Set-Cookie", "private=bad")
		w.Write([]byte("{}"))
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	handler := bridgeHandler(target, map[string]bool{"unit.test": true}, "internal", func(_ context.Context, addr string) (string, error) {
		if addr == "unknown" {
			return "", errors.New("unverified")
		}
		return "verified", nil
	})
	for _, tc := range []struct {
		path, host, header, addr string
		want                     int
	}{
		{rcPath, "unit.test", "", "known", 200},
		{rcPath, "other", "", "known", 403},
		{rcPath, "unit.test", "Origin", "known", 403},
		{rcPath, "unit.test", "Upgrade", "known", 403},
		{rcPath, "unit.test", "", "unknown", 403},
		{"/api/tailscale/status", "unit.test", "", "known", 403},
		{rcPath + "?code=X", "unit.test", "", "known", 403},
	} {
		r := httptest.NewRequest("POST", tc.path, strings.NewReader("{}"))
		r.Host = tc.host
		r.RemoteAddr = tc.addr
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-DSH-Peer", "untrusted")
		r.Header.Set("Cookie", "a=b")
		r.Header.Set("Authorization", "test")
		if tc.header != "" {
			r.Header.Set(tc.header, "reject")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != tc.want || w.Header().Get("Set-Cookie") != "" {
			t.Errorf("%v: %d", tc, w.Code)
		}
	}
}

func TestStopTerminatesActiveRequest(t *testing.T) {
	started := make(chan struct{})
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
		close(done)
	}))
	defer srv.Close()
	proxy := &ServerProxy{server: srv.Config, status: ExposeStatus{Active: true}}
	go func() {
		resp, _ := srv.Client().Get(srv.URL)
		if resp != nil {
			resp.Body.Close()
		}
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("no request")
	}
	if err := proxy.Stop(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("request still active")
	}
	if proxy.Status().Active {
		t.Fatal("still active")
	}
}
