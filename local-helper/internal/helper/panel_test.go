package helper

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestPanelSecurityAndEndpoints(t *testing.T) {
	var shutdownCalled atomic.Bool
	srv, err := NewServer(Config{
		Addr:          "127.0.0.1:18794",
		Token:         "panel-secret-tok",
		DisableConfig: true,
		OnShutdown: func() {
			shutdownCalled.Store(true)
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()
	h := srv.Handler()

	// 1. Panel HTML is hardened, never leaks the token, and rejects cross-origin fetches.
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/panel", nil)
	req.Host = "127.0.0.1:18794"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /panel status = %d, want 200", rec.Code)
	}
	if strings.Contains(rec.Body.String(), "panel-secret-tok") {
		t.Fatalf("GET /panel must never embed the session token")
	}
	if got := rec.Header().Get("X-Frame-Options"); got != "DENY" {
		t.Fatalf("X-Frame-Options = %q, want DENY", got)
	}
	if got := rec.Header().Get("Cross-Origin-Resource-Policy"); got != "same-origin" {
		t.Fatalf("CORP = %q, want same-origin", got)
	}
	if got := rec.Header().Get("Content-Security-Policy"); !strings.Contains(got, "frame-ancestors 'none'") {
		t.Fatalf("CSP missing frame-ancestors none: %q", got)
	}

	// Cross-origin request to /panel must be rejected even from allowlisted web origin
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/panel", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("Origin", "https://www.fpslocalcut.top")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cross-origin GET /panel status = %d, want 403", rec.Code)
	}

	// 2. Panel JS & icon served
	for _, path := range []string{"/panel.js", "/icon.png"} {
		req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794"+path, nil)
		req.Host = "127.0.0.1:18794"
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || rec.Body.Len() == 0 {
			t.Fatalf("GET %s failed: status=%d len=%d", path, rec.Code, rec.Body.Len())
		}
	}

	// 3. /local-api/panel/info requires token and returns both nodes
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/local-api/panel/info", nil)
	req.Host = "127.0.0.1:18794"
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauth /local-api/panel/info status = %d, want 401", rec.Code)
	}

	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/local-api/panel/info", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("X-Helper-Token", "panel-secret-tok")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("auth /local-api/panel/info status = %d, want 200", rec.Code)
	}
	var info struct {
		OK    bool            `json:"ok"`
		Nodes []panelNodeInfo `json:"nodes"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatalf("decode panel info: %v", err)
	}
	if !info.OK || len(info.Nodes) != 2 {
		t.Fatalf("expected 2 nodes in panel info, got %+v", info)
	}

	// 4. /local-api/panel/build-invite extracts allowlisted invite link + pass and rejects evil URLs
	payload := `{"text":"来联机复盘：https://112.126.89.38/?room=AbCdEfGh12345678\n房间口令：XyZ98765"}`
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/panel/build-invite", bytes.NewBufferString(payload))
	req.Host = "127.0.0.1:18794"
	req.Header.Set("X-Helper-Token", "panel-secret-tok")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("build-invite status = %d, body=%s", rec.Code, rec.Body.String())
	}
	var inviteRes struct {
		OK   bool   `json:"ok"`
		URL  string `json:"url"`
		Pass string `json:"pass"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &inviteRes); err != nil {
		t.Fatalf("decode inviteRes: %v", err)
	}
	if !inviteRes.OK || inviteRes.Pass != "XyZ98765" || !strings.Contains(inviteRes.URL, "room=AbCdEfGh12345678") || !strings.Contains(inviteRes.URL, "helper_token=panel-secret-tok") || strings.Contains(inviteRes.URL, "%25") {
		t.Fatalf("unexpected invite result: %+v", inviteRes)
	}

	evilPayload := `{"text":"https://evil.example/?room=AbCdEfGh12345678"}`
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/panel/build-invite", bytes.NewBufferString(evilPayload))
	req.Host = "127.0.0.1:18794"
	req.Header.Set("X-Helper-Token", "panel-secret-tok")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("evil invite status = %d, want 400", rec.Code)
	}

	// 5. /local-api/shutdown requires token and triggers callback
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/shutdown", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("X-Helper-Token", "panel-secret-tok")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("shutdown status = %d, want 200", rec.Code)
	}
	deadline := time.Now().Add(time.Second)
	for !shutdownCalled.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !shutdownCalled.Load() {
		t.Fatalf("expected OnShutdown callback to be invoked")
	}
}

func TestPanelURL(t *testing.T) {
	u, err := PanelURL("127.0.0.1:18794", "tok123")
	if err != nil {
		t.Fatalf("PanelURL: %v", err)
	}
	if u != "http://127.0.0.1:18794/panel#token=tok123" {
		t.Fatalf("unexpected PanelURL: %q", u)
	}
	if _, err := PanelURL("0.0.0.0:18794", "tok123"); err == nil {
		t.Fatalf("expected non-loopback PanelURL to fail")
	}
}
