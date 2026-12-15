package main

import (
	"encoding/json"
	"sync"
)

// Request is an NDJSON RPC command sent from the Node.js DSH plugin to the sidecar over stdin.
type Request struct {
	ID     string          `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params,omitempty"`
}

// Response is an NDJSON RPC reply sent back to the Node.js plugin over stdout.
type Response struct {
	ID     string `json:"id"`
	OK     bool   `json:"ok"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
}

// Event is an unsolicited push notification sent over stdout.
type Event struct {
	Event string `json:"event"`
	Data  any    `json:"data"`
}

type LogEvent struct {
	Level   string `json:"level"`
	Message string `json:"message"`
}

type LoginParams struct {
	Hostname    string `json:"hostname,omitempty"`
	AuthKey     string `json:"authKey,omitempty"`
	ControlURL  string `json:"controlUrl,omitempty"`
	StateDir    string `json:"stateDir,omitempty"`
	Ephemeral   bool   `json:"ephemeral,omitempty"`
	Interactive *bool  `json:"interactive,omitempty"`
}

type ExposeParams struct {
	TargetURL   string `json:"targetUrl"`
	PreferHTTPS bool   `json:"preferHttps"`
	PairingCode string `json:"pairingCode,omitempty"`
}

type ConnectParams struct {
	ID                 string `json:"id,omitempty"`
	TargetURL          string `json:"targetUrl"`
	LocalPort          int    `json:"localPort,omitempty"`
	InsecureSkipVerify bool   `json:"insecureSkipVerify,omitempty"`
	PairingCode        string `json:"pairingCode,omitempty"`
}

type DisconnectParams struct {
	ID string `json:"id"`
}

type PingParams struct {
	Target string `json:"target"`
}

type SelfInfo struct {
	ID                string   `json:"id"`
	Hostname          string   `json:"hostname"`
	DNSName           string   `json:"dnsName"`
	TailscaleIPs      []string `json:"tailscaleIPs"`
	CertDomains       []string `json:"certDomains"`
	HTTPSCertsEnabled bool     `json:"httpsCertsEnabled"`
	HTTPSSetupURL     string   `json:"httpsSetupUrl,omitempty"`
	LoginName         string   `json:"loginName,omitempty"`
	DisplayName       string   `json:"displayName,omitempty"`
	TailnetName       string   `json:"tailnetName,omitempty"`
	Online            bool     `json:"online"`
}

type PeerInfo struct {
	ID             string   `json:"id"`
	Hostname       string   `json:"hostname"`
	DNSName        string   `json:"dnsName"`
	TailscaleIPs   []string `json:"tailscaleIPs"`
	OS             string   `json:"os,omitempty"`
	Online         bool     `json:"online"`
	Active         bool     `json:"active"`
	CurAddr        string   `json:"curAddr,omitempty"`
	Relay          string   `json:"relay,omitempty"`
	IsDshCandidate bool     `json:"isDshCandidate"`
	HttpsURL       string   `json:"httpsUrl,omitempty"`
	HttpURL        string   `json:"httpUrl,omitempty"`
}

type ExposeStatus struct {
	Active              bool   `json:"active"`
	TargetURL           string `json:"targetUrl,omitempty"`
	PublicURL           string `json:"publicUrl,omitempty"`
	Scheme              string `json:"scheme,omitempty"`
	HTTPSEnabled        bool   `json:"httpsEnabled"`
	HTTPSNotice         string `json:"httpsNotice,omitempty"`
	HTTPSSetupURL       string `json:"httpsSetupUrl,omitempty"`
	PairingCodeRequired bool   `json:"pairingCodeRequired"`
	Error               string `json:"error,omitempty"`
}

type TunnelStatus struct {
	ID        string `json:"id"`
	TargetURL string `json:"targetUrl"`
	LocalURL  string `json:"localUrl"`
	LocalPort int    `json:"localPort"`
	CreatedAt string `json:"createdAt"`
	LastError string `json:"lastError,omitempty"`
}

type NodeStatus struct {
	Running      bool           `json:"running"`
	BackendState string         `json:"backendState"`
	Hostname     string         `json:"hostname"`
	StateDir     string         `json:"stateDir"`
	ControlURL   string         `json:"controlUrl,omitempty"`
	AuthURL      string         `json:"authUrl,omitempty"`
	Self         *SelfInfo      `json:"self,omitempty"`
	Peers        []PeerInfo     `json:"peers"`
	Expose       ExposeStatus   `json:"expose"`
	Tunnels      []TunnelStatus `json:"tunnels"`
	LastError    string         `json:"lastError,omitempty"`
}

type PingResult struct {
	Target         string  `json:"target"`
	Direct         bool    `json:"direct"`
	Endpoint       string  `json:"endpoint,omitempty"`
	DERPRegionCode string  `json:"derpRegionCode,omitempty"`
	DERPRegionID   int     `json:"derpRegionId,omitempty"`
	LatencyMs      float64 `json:"latencyMs"`
	Error          string  `json:"error,omitempty"`
}

// Writer serializes NDJSON lines safely across goroutines.
type JSONWriter struct {
	mu  sync.Mutex
	enc *json.Encoder
}

func NewJSONWriter(enc *json.Encoder) *JSONWriter {
	return &JSONWriter{enc: enc}
}

func (w *JSONWriter) SendResponse(resp Response) {
	w.mu.Lock()
	defer w.mu.Unlock()
	_ = w.enc.Encode(resp)
}

func (w *JSONWriter) SendEvent(name string, data any) {
	w.mu.Lock()
	defer w.mu.Unlock()
	_ = w.enc.Encode(Event{Event: name, Data: data})
}

func (w *JSONWriter) Log(level, msg string) {
	w.SendEvent("log", LogEvent{Level: level, Message: msg})
}
