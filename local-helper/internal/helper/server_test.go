package helper

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestAllowedOrigin(t *testing.T) {
	allowed := []string{
		"https://112.126.89.38",
		"https://www.fpslocalcut.top",
		"https://review.fpslocalcut.top",
		"https://www.fpslocalcut.top:8443",
		"http://127.0.0.1:8793",
		"http://localhost:18811",
		"https://127.0.0.1:8443",
	}
	for _, origin := range allowed {
		if !AllowedOrigin(origin, nil) {
			t.Errorf("expected origin %q to be allowed", origin)
		}
	}

	blocked := []string{
		"",
		"null",
		"https://evil.example",
		"https://www.fpslocalcut.top.evil.example",
		"https://user@www.fpslocalcut.top",
		"https://www.fpslocalcut.top/path",
		"http://192.168.1.5:8080",
		"file://",
		"javascript:alert(1)",
	}
	for _, origin := range blocked {
		if AllowedOrigin(origin, nil) {
			t.Errorf("expected origin %q to be rejected", origin)
		}
	}
}

func TestAllowedHost(t *testing.T) {
	listen := "127.0.0.1:18794"
	for _, valid := range []string{"127.0.0.1:18794", "localhost:18794", "LOCALHOST:18794"} {
		if !AllowedHost(valid, listen) {
			t.Errorf("expected Host %q to be allowed for %q", valid, listen)
		}
	}
	for _, invalid := range []string{"", "evil.example:18794", "127.0.0.1:9999", "localhost", "192.168.1.2:18794"} {
		if AllowedHost(invalid, listen) {
			t.Errorf("expected Host %q to be rejected for %q", invalid, listen)
		}
	}
}

func TestValidateFileName(t *testing.T) {
	for _, ok := range []string{"clip-01.mp4", "apex_2026-12-25.mkv", "中文片段.mp4"} {
		if err := ValidateFileName(ok); err != nil {
			t.Errorf("expected %q to be valid, got %v", ok, err)
		}
	}
	for _, bad := range []string{
		"", ".", "..", "../escape.mp4", `a\b.mp4`, "a/b.mp4",
		"CON", "con.mp4", "NUL.mkv", "COM1.mp4", "LPT9.txt",
		"clip.mp4.", "clip.mp4 ", "bad<name>.mp4", "bad|name.mp4", "bad\x00.mp4",
	} {
		if err := ValidateFileName(bad); err == nil {
			t.Errorf("expected %q to be rejected", bad)
		}
	}
}

func TestServerSecurityAndHealth(t *testing.T) {
	srv, err := NewServer(Config{Addr: "127.0.0.1:18794", Token: "secret-token-123", DisableConfig: true})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	handler := srv.Handler()

	// 1. DNS rebinding Host rejected
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/local-api/health", nil)
	req.Host = "evil.example:18794"
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("evil host status = %d, want 403", rec.Code)
	}

	// 2. Disallowed Origin rejected
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/local-api/health", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("Origin", "https://evil.example")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("evil origin status = %d, want 403", rec.Code)
	}

	// 3. Preflight OPTIONS reflects allowed Origin + CORP + PNA
	req = httptest.NewRequest(http.MethodOptions, "http://127.0.0.1:18794/local-api/pair/verify", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("Origin", "https://www.fpslocalcut.top")
	req.Header.Set("Access-Control-Request-Private-Network", "true")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("preflight status = %d, want 204", rec.Code)
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "https://www.fpslocalcut.top" {
		t.Fatalf("ACAO = %q, want https://www.fpslocalcut.top", got)
	}
	if got := rec.Header().Get("Cross-Origin-Resource-Policy"); got != "cross-origin" {
		t.Fatalf("CORP = %q, want cross-origin", got)
	}
	if got := rec.Header().Get("Access-Control-Allow-Private-Network"); got != "true" {
		t.Fatalf("ACAPN = %q, want true", got)
	}

	// 4. Unauthenticated health hides scopes and reports authenticated: false
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/local-api/health", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("Origin", "https://review.fpslocalcut.top")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("unauth health status = %d, want 200", rec.Code)
	}
	var unauth HealthResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &unauth); err != nil {
		t.Fatalf("decode unauth health: %v", err)
	}
	if !unauth.OK || unauth.Authenticated || len(unauth.Scopes) != 0 {
		t.Fatalf("unexpected unauth health payload: %+v", unauth)
	}

	// 5. Authenticated health via header exposes scope status
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/local-api/health", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("X-Helper-Token", "secret-token-123")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("auth health status = %d, want 200", rec.Code)
	}
	var authed HealthResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &authed); err != nil {
		t.Fatalf("decode auth health: %v", err)
	}
	if !authed.Authenticated || len(authed.Scopes) != 4 {
		t.Fatalf("unexpected auth health payload: %+v", authed)
	}

	// 6. Pair verify requires valid token
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/pair/verify", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("X-Helper-Token", "wrong")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("bad token verify status = %d, want 401", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/pair/verify", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("X-Helper-Token", "secret-token-123")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid token verify status = %d, want 200", rec.Code)
	}
}

func TestListenFallbackWhenPortBusy(t *testing.T) {
	occupied, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("occupy port: %v", err)
	}
	defer occupied.Close()

	srv, err := NewServer(Config{Addr: occupied.Addr().String(), Token: "tok", DisableConfig: true})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ln, actual, err := srv.Listen()
	if err != nil {
		t.Fatalf("Listen fallback failed: %v", err)
	}
	defer ln.Close()
	if actual == occupied.Addr().String() {
		t.Fatalf("expected fallback port different from occupied %q", actual)
	}
	if !strings.HasPrefix(actual, "127.0.0.1:") {
		t.Fatalf("expected loopback fallback addr, got %q", actual)
	}
}

func TestPairingURLPreservesFragmentAndRejectsEvilOrigin(t *testing.T) {
	for _, target := range []string{
		DefaultLandingURL,
		AltLandingURL,
		DefaultWorkspaceURL,
		DefaultReviewRoomURL,
		AltWorkspaceURL,
		AltReviewRoomURL,
		"https://112.126.89.38/?room=abc#handoff=xyz",
		"https://review.fpslocalcut.top/?room=abc#handoff=xyz",
	} {
		got, err := PairingURL(target, "127.0.0.1:18794", "tok123", nil)
		if err != nil {
			t.Fatalf("PairingURL(%q): %v", target, err)
		}
		if strings.Contains(got, "%25") {
			t.Fatalf("double-encoded fragment in %q", got)
		}
		parsed, err := url.Parse(got)
		if err != nil {
			t.Fatalf("parse result for %q: %v", target, err)
		}
		frag, _ := url.ParseQuery(parsed.Fragment)
		if frag.Get("helper_addr") != "127.0.0.1:18794" || frag.Get("helper_token") != "tok123" {
			t.Fatalf("unexpected fragment for %q: %v", target, frag)
		}
		if strings.Contains(target, "handoff=xyz") && frag.Get("handoff") != "xyz" {
			t.Fatalf("handoff fragment lost for %q: %v", target, frag)
		}
	}

	if _, err := PairingURL("https://evil.example/", "127.0.0.1:18794", "tok123", nil); err == nil {
		t.Fatalf("expected evil origin to be rejected")
	}
}

func TestAutoPairSecurityGuards(t *testing.T) {
	srv, err := NewServer(Config{Addr: "127.0.0.1:18794", Token: "auto-secret-tok", DisableConfig: true})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()
	h := srv.Handler()

	// 1. Missing Origin rejected
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/pair/auto", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("X-Apex-Helper-Pair", "1")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("missing origin status = %d, want 403", rec.Code)
	}

	// 2. Evil Origin rejected
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/pair/auto", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("X-Apex-Helper-Pair", "1")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("evil origin status = %d, want 403", rec.Code)
	}

	// 3. Missing custom preflight header rejected
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/pair/auto", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("Origin", "https://112.126.89.38")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("missing pair header status = %d, want 403", rec.Code)
	}

	// 4. Allowlisted Origin + custom preflight header succeeds and returns session token
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/pair/auto", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("Origin", "https://112.126.89.38")
	req.Header.Set("X-Apex-Helper-Pair", "1")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid auto-pair status = %d, want 200", rec.Code)
	}
	var payload struct {
		OK            bool   `json:"ok"`
		Authenticated bool   `json:"authenticated"`
		Token         string `json:"token"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode auto-pair: %v", err)
	}
	if !payload.OK || !payload.Authenticated || payload.Token != "auto-secret-tok" {
		t.Fatalf("unexpected auto-pair payload: %+v", payload)
	}
}
