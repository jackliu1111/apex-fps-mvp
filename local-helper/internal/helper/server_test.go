package helper

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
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
	req = httptest.NewRequest(http.MethodOptions, "http://127.0.0.1:18794/local-api/health", nil)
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
	if !authed.Authenticated || len(authed.Scopes) != 3 {
		t.Fatalf("unexpected auth health payload: %+v", authed)
	}

	for _, scope := range []string{"watch", "export", "roomCache"} {
		if _, ok := authed.Scopes[scope]; !ok {
			t.Errorf("missing %s grant in authenticated health", scope)
		}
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

func TestHealthIncludesWorkspaceURL(t *testing.T) {
	unset, err := NewServer(Config{Addr: "127.0.0.1:18794", Token: "tok", DisableConfig: true})
	if err != nil {
		t.Fatalf("NewServer unset: %v", err)
	}
	defer unset.Close()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/local-api/health", nil)
	req.Host = "127.0.0.1:18794"
	unset.Handler().ServeHTTP(rec, req)
	var raw map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatalf("decode unset health: %v", err)
	}
	if _, exists := raw["workspaceUrl"]; exists {
		t.Fatalf("expected workspaceUrl omitted when unset, got %v", raw["workspaceUrl"])
	}

	pages, err := NewLaunchPages("http://127.0.0.1:8793/", "http://127.0.0.1:18811/")
	if err != nil {
		t.Fatalf("NewLaunchPages: %v", err)
	}
	configured, err := NewServer(Config{Addr: "127.0.0.1:18794", Token: "secret-tok", Pages: pages, DisableConfig: true})
	if err != nil {
		t.Fatalf("NewServer configured: %v", err)
	}
	defer configured.Close()
	for _, token := range []string{"", "secret-tok"} {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794/local-api/health", nil)
		req.Host = "127.0.0.1:18794"
		if token != "" {
			req.Header.Set("X-Helper-Token", token)
		}
		configured.Handler().ServeHTTP(rec, req)
		var resp HealthResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode health: %v", err)
		}
		if resp.WorkspaceURL != "http://127.0.0.1:8793/" || strings.Contains(rec.Body.String(), "secret-tok") {
			t.Fatalf("unexpected workspaceUrl payload (token=%q): %s", token, rec.Body.String())
		}
	}
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/pair/auto", nil)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("Origin", "http://127.0.0.1:18811")
	req.Header.Set("X-Apex-Helper-Pair", "1")
	configured.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("pair/auto status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var pair map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &pair); err != nil {
		t.Fatalf("decode pair/auto: %v", err)
	}
	if pair["workspaceUrl"] != "http://127.0.0.1:8793/" {
		t.Fatalf("pair/auto workspaceUrl = %v, want http://127.0.0.1:8793/", pair["workspaceUrl"])
	}
}

func TestExtraOriginsAllowedOnStagingAndAutoUpload(t *testing.T) {
	const customOrigin = "https://private.example"
	srv, err := NewServer(Config{
		Addr:         "127.0.0.1:18794",
		Token:        "tok-extra",
		ExtraOrigins: []string{customOrigin},
		ConfigPath:   filepath.Join(t.TempDir(), "helper.json"),
		WatchDir:     t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()
	h := srv.Handler()

	// Custom ExtraOrigins passes staging and auto-upload guards (and roomAddress validation on claims).
	for _, tc := range []struct {
		method, path string
		want         int
	}{
		{http.MethodGet, "/local-api/staging/deliveries", http.StatusOK},
		{http.MethodGet, "/local-api/staging/claims?roomId=room_extra", http.StatusOK},
		{http.MethodGet, "/local-api/auto-upload", http.StatusOK},
	} {
		req := httptest.NewRequest(tc.method, "http://127.0.0.1:18794"+tc.path, nil)
		req.Host = "127.0.0.1:18794"
		req.Header.Set("X-Helper-Token", "tok-extra")
		req.Header.Set("Origin", customOrigin)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != tc.want {
			t.Fatalf("%s %s with ExtraOrigins = %d, want %d; body=%s", tc.method, tc.path, rec.Code, tc.want, rec.Body.String())
		}
	}

	// Disallowed, wildcard, uppercase, and path origins are still rejected with 403.
	for _, path := range []string{"/local-api/staging/deliveries", "/local-api/auto-upload"} {
		for _, badOrigin := range []string{"https://evil.example", "*", "https://PRIVATE.example", customOrigin + "/path"} {
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18794"+path, nil)
			req.Host = "127.0.0.1:18794"
			req.Header.Set("X-Helper-Token", "tok-extra")
			req.Header.Set("Origin", badOrigin)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s with bad origin %q = %d, want 403", path, badOrigin, rec.Code)
			}
		}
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
