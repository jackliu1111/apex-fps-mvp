package helper

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestRegressionPickDirIgnoresClientPrompt(t *testing.T) {
	exportDir := t.TempDir()
	cacheDir := t.TempDir()
	watchDir := t.TempDir()

	var gotPrompts []string
	srv, err := NewServer(Config{
		Addr:          "127.0.0.1:18794",
		Token:         "tok-143",
		DisableConfig: true,
		PickDirFunc: func(_ context.Context, prompt string) (string, error) {
			gotPrompts = append(gotPrompts, prompt)
			switch len(gotPrompts) {
			case 1:
				return exportDir, nil
			case 2:
				return cacheDir, nil
			case 3:
				return watchDir, nil
			default:
				return cacheDir, nil
			}
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()
	h := srv.Handler()

	malicious := `\" & (do shell script "id")`
	cases := []struct {
		scope      string
		wantPrompt string
	}{
		{ScopeExport, "选择导出输出目录"},
		{ScopeRoomCache, "选择复盘房媒体缓存目录（推荐非 C 盘，可随时清理）"},
		{ScopeWatch, "选择只读录像监听目录"},
	}

	for i, tc := range cases {
		body, _ := json.Marshal(map[string]string{
			"scope":  tc.scope,
			"prompt": malicious,
		})
		rec := doReq(t, h, http.MethodPost, "/local-api/pick-dir", body, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("pick-dir(%s) status=%d body=%s", tc.scope, rec.Code, rec.Body.String())
		}
		if len(gotPrompts) != i+1 {
			t.Fatalf("pick-dir(%s) did not invoke PickDirFunc", tc.scope)
		}
		if gotPrompts[i] != tc.wantPrompt {
			t.Errorf("pick-dir(%s) forwarded untrusted prompt %q, want fixed %q", tc.scope, gotPrompts[i], tc.wantPrompt)
		}
	}

	// Server.PickDirectory Go API still supports custom prompts for native tray callers.
	if _, cancelled, err := srv.PickDirectory(context.Background(), ScopeRoomCache, "更换缓存目录"); err != nil || cancelled {
		t.Fatalf("Server.PickDirectory failed: cancelled=%v err=%v", cancelled, err)
	}
	if got := gotPrompts[len(gotPrompts)-1]; got != "更换缓存目录" {
		t.Errorf("Server.PickDirectory prompt = %q, want %q", got, "更换缓存目录")
	}
}

func TestRegressionRoomCacheFilesScopeRejected(t *testing.T) {
	cacheParent := t.TempDir()
	secretPath := filepath.Join(cacheParent, "secret.txt")
	if err := os.WriteFile(secretPath, []byte("TOP-SECRET-DATA"), 0o600); err != nil {
		t.Fatal(err)
	}

	srv, err := NewServer(Config{
		Addr:          "127.0.0.1:18794",
		Token:         "tok-143",
		DisableConfig: true,
		RoomCacheDir:  cacheParent,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()
	h := srv.Handler()

	if IsWritableScope(ScopeRoomCache) {
		t.Errorf("IsWritableScope(ScopeRoomCache) = true, want false")
	}

	tok := EncodeFileToken("secret.txt")

	// 1. Listing cache parent directory via /local-api/files?scope=room-cache must be rejected.
	rec := doReq(t, h, http.MethodGet, "/local-api/files?scope=room-cache", nil, nil)
	if rec.Code < 400 || rec.Code >= 500 {
		t.Errorf("GET /local-api/files?scope=room-cache status=%d body=%s, want 4xx", rec.Code, rec.Body.String())
	}

	// 2. Reading a file in cache parent directory via /local-api/files/{tok}?scope=room-cache must be rejected.
	rec = doReq(t, h, http.MethodGet, "/local-api/files/"+tok+"?scope=room-cache", nil, nil)
	if rec.Code < 400 || rec.Code >= 500 {
		t.Errorf("GET /local-api/files/{tok}?scope=room-cache status=%d body=%s, want 4xx", rec.Code, rec.Body.String())
	}

	// 3. Deleting a file in cache parent directory via DELETE /local-api/files/{tok}?scope=room-cache must be rejected.
	rec = doReq(t, h, http.MethodDelete, "/local-api/files/"+tok+"?scope=room-cache", nil, nil)
	if rec.Code < 400 || rec.Code >= 500 {
		t.Errorf("DELETE /local-api/files/{tok}?scope=room-cache status=%d body=%s, want 4xx", rec.Code, rec.Body.String())
	}

	// 4. Creating a write session in room-cache scope must be rejected.
	rec = doReq(t, h, http.MethodPost, "/local-api/writes", []byte(`{"scope":"room-cache","name":"evil.txt"}`), nil)
	if rec.Code < 400 || rec.Code >= 500 {
		t.Errorf("POST /local-api/writes scope=room-cache status=%d body=%s, want 4xx", rec.Code, rec.Body.String())
	}

	// Secret file in parent directory must remain untouched.
	got, err := os.ReadFile(secretPath)
	if err != nil || string(got) != "TOP-SECRET-DATA" {
		t.Fatalf("secret file in cache parent was altered or deleted: data=%q err=%v", got, err)
	}

	// /local-api/cache/* endpoints must still work cleanly inside ApexRoomCache/.
	payload := []byte("cached-clip-bytes")
	openBody, _ := json.Marshal(map[string]any{
		"roomId":    "room1",
		"clipId":    "clip1",
		"name":      "clip1.mp4",
		"size":      len(payload),
		"chunkSize": len(payload),
		"chunks":    1,
	})
	rec = doReq(t, h, http.MethodPost, "/local-api/cache/clips/open", openBody, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("cache open status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, h, http.MethodPut, "/local-api/cache/rooms/room1/clips/clip1/chunks/0", payload, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("cache write chunk status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, h, http.MethodGet, "/local-api/cache/rooms/room1/clips/clip1?token=tok-143", nil, map[string]string{"X-Helper-Token": ""})
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), payload) {
		t.Fatalf("cache read status=%d body=%q", rec.Code, rec.Body.Bytes())
	}
}

func TestRegressionQueryTokenOnlyAllowedOnReadMethods(t *testing.T) {
	exportDir := t.TempDir()
	existing := filepath.Join(exportDir, "clip.mp4")
	if err := os.WriteFile(existing, []byte("hello-export"), 0o600); err != nil {
		t.Fatal(err)
	}
	tok := EncodeFileToken("clip.mp4")

	srv, err := NewServer(Config{
		Addr:          "127.0.0.1:18794",
		Token:         "tok-143",
		DisableConfig: true,
		ExportDir:     exportDir,
		PickDirFunc: func(_ context.Context, _ string) (string, error) {
			return exportDir, nil
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()
	h := srv.Handler()

	// Mutating methods with ?token= and NO X-Helper-Token header must return 401.
	mutating := []struct {
		method string
		path   string
		body   []byte
	}{
		{http.MethodPost, "/local-api/pick-dir?token=tok-143", []byte(`{"scope":"export"}`)},
		{http.MethodDelete, "/local-api/files/" + tok + "?scope=export&token=tok-143", nil},
		{http.MethodPost, "/local-api/writes?token=tok-143", []byte(`{"scope":"export","name":"new.mp4"}`)},
	}
	for _, tc := range mutating {
		rec := doReq(t, h, tc.method, tc.path, tc.body, map[string]string{"X-Helper-Token": ""})
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("%s %s without X-Helper-Token status=%d body=%s, want 401", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// File must still exist because DELETE was rejected.
	if _, err := os.Stat(existing); err != nil {
		t.Fatalf("existing export file was deleted despite missing X-Helper-Token: %v", err)
	}

	// GET and HEAD endpoints still accept ?token= for <video> and EventSource compatibility.
	rec := doReq(t, h, http.MethodGet, "/local-api/files/"+tok+"?scope=export&token=tok-143", nil, map[string]string{"X-Helper-Token": ""})
	if rec.Code != http.StatusOK || rec.Body.String() != "hello-export" {
		t.Fatalf("GET with ?token= failed: status=%d body=%q", rec.Code, rec.Body.String())
	}
	rec = doReq(t, h, http.MethodHead, "/local-api/files/"+tok+"?scope=export&token=tok-143", nil, map[string]string{"X-Helper-Token": ""})
	if rec.Code != http.StatusOK {
		t.Fatalf("HEAD with ?token= failed: status=%d", rec.Code)
	}
	rec = doReq(t, h, http.MethodGet, "/local-api/health?token=tok-143", nil, map[string]string{"X-Helper-Token": ""})
	var health HealthResponse
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &health) != nil || !health.Authenticated {
		t.Fatalf("GET /local-api/health?token= failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestRegressionAutoPairRejectsArbitraryLoopbackOriginByDefault(t *testing.T) {
	doPair := func(h http.Handler, origin string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18794/local-api/pair/auto", nil)
		req.Host = "127.0.0.1:18794"
		req.Header.Set("Origin", origin)
		req.Header.Set("X-Apex-Helper-Pair", "1")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// 1. Default production server: rejects arbitrary loopback origins, allows DefaultAllowedOrigins.
	prodSrv, err := NewServer(Config{
		Addr:          "127.0.0.1:18794",
		Token:         "prod-secret-token",
		DisableConfig: true,
	})
	if err != nil {
		t.Fatalf("NewServer(prod): %v", err)
	}
	defer prodSrv.Close()
	prodH := prodSrv.Handler()

	for _, origin := range []string{"http://localhost:3000", "http://127.0.0.1:3000", "https://localhost:3000"} {
		if rec := doPair(prodH, origin); rec.Code != http.StatusForbidden {
			t.Errorf("prod pair/auto from %q status=%d body=%s, want 403", origin, rec.Code, rec.Body.String())
		}
	}
	if rec := doPair(prodH, "https://www.fpslocalcut.top"); rec.Code != http.StatusOK {
		t.Fatalf("prod pair/auto from allowlisted origin status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 2. Configured Pages + ExtraOrigins: allows exact configured origins, still rejects other loopback ports.
	pages, err := NewLaunchPages("http://127.0.0.1:8793/", "http://localhost:18811/review/")
	if err != nil {
		t.Fatalf("NewLaunchPages: %v", err)
	}
	if pages.RoomBaseURL() != "http://localhost:18811/review/" {
		t.Fatalf("RoomBaseURL = %q, want http://localhost:18811/review/", pages.RoomBaseURL())
	}
	scopedSrv, err := NewServer(Config{
		Addr:          "127.0.0.1:18794",
		Token:         "scoped-secret-token",
		DisableConfig: true,
		Pages:         pages,
		ExtraOrigins:  []string{"https://private.example", "http://127.0.0.1:9999"},
	})
	if err != nil {
		t.Fatalf("NewServer(scoped): %v", err)
	}
	defer scopedSrv.Close()
	scopedH := scopedSrv.Handler()

	for _, allowed := range []string{
		"https://www.fpslocalcut.top",
		"http://127.0.0.1:8793",
		"http://localhost:18811",
		"https://private.example",
		"http://127.0.0.1:9999",
	} {
		if rec := doPair(scopedH, allowed); rec.Code != http.StatusOK {
			t.Errorf("scoped pair/auto from %q status=%d body=%s, want 200", allowed, rec.Code, rec.Body.String())
		}
	}
	for _, blocked := range []string{
		"http://localhost:3000",
		"http://localhost:8793",
		"http://127.0.0.1:18811",
		"https://evil.example",
	} {
		if rec := doPair(scopedH, blocked); rec.Code != http.StatusForbidden {
			t.Errorf("scoped pair/auto from %q status=%d body=%s, want 403", blocked, rec.Code, rec.Body.String())
		}
	}

	// 3. Explicit AllowAnyLoopbackOrigin: allows arbitrary loopback origins, still rejects evil public origins.
	devSrv, err := NewServer(Config{
		Addr:                   "127.0.0.1:18794",
		Token:                  "dev-secret-token",
		DisableConfig:          true,
		AllowAnyLoopbackOrigin: true,
	})
	if err != nil {
		t.Fatalf("NewServer(dev): %v", err)
	}
	defer devSrv.Close()
	devH := devSrv.Handler()

	for _, allowed := range []string{"http://localhost:3000", "http://127.0.0.1:3000", "https://www.fpslocalcut.top"} {
		if rec := doPair(devH, allowed); rec.Code != http.StatusOK {
			t.Errorf("dev pair/auto from %q status=%d body=%s, want 200", allowed, rec.Code, rec.Body.String())
		}
	}
	for _, blocked := range []string{"https://evil.example", "http://localhost:3000/path"} {
		if rec := doPair(devH, blocked); rec.Code != http.StatusForbidden {
			t.Errorf("dev pair/auto from %q status=%d body=%s, want 403", blocked, rec.Code, rec.Body.String())
		}
	}
}
