package helper

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func doReq(t *testing.T, h http.Handler, method, target string, body []byte, hdrs map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var rbody *bytes.Reader
	if body != nil {
		rbody = bytes.NewReader(body)
	} else {
		rbody = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, "http://127.0.0.1:18794"+target, rbody)
	req.Host = "127.0.0.1:18794"
	req.Header.Set("Origin", "https://www.fpslocalcut.top")
	req.Header.Set("X-Helper-Token", "tok-143")
	for k, v := range hdrs {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func canonicalTestDir(t *testing.T, path string) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestPickDirPersistenceAndRandomOffsetWriteCommit(t *testing.T) {
	base := t.TempDir()
	exportDir := filepath.Join(base, "MyExports")
	if err := os.MkdirAll(exportDir, 0o755); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(base, "cfg", "helper.json")

	// Seed a stale temp file to verify startup sweep cleans it up.
	stale := filepath.Join(exportDir, tempFilePrefix+"stale123"+tempFileSuffix)
	if err := os.WriteFile(stale, []byte("orphan"), 0o644); err != nil {
		t.Fatal(err)
	}

	pickCalled := false
	srv, err := NewServer(Config{
		Addr:       "127.0.0.1:18794",
		Token:      "tok-143",
		ConfigPath: cfgPath,
		PickDirFunc: func(ctx context.Context, prompt string) (string, error) {
			pickCalled = true
			return exportDir, nil
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()
	h := srv.Handler()

	// 1. Pick export directory via native picker hook
	rec := doReq(t, h, http.MethodPost, "/local-api/pick-dir", []byte(`{"scope":"export"}`), nil)
	if rec.Code != http.StatusOK || !pickCalled {
		t.Fatalf("pick-dir failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("expected stale temp file to be swept on pick-dir")
	}

	// 2. Restart server using same ConfigPath -> persisted export dir survives without re-picking!
	srv2, err := NewServer(Config{Addr: "127.0.0.1:18794", Token: "tok-143", ConfigPath: cfgPath})
	if err != nil {
		t.Fatalf("NewServer restart: %v", err)
	}
	defer srv2.Close()
	h2 := srv2.Handler()

	rec = doReq(t, h2, http.MethodGet, "/local-api/health", nil, nil)
	var health HealthResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode health: %v", err)
	}
	if !health.Scopes["export"].Configured || health.Scopes["export"].Name != "MyExports" {
		t.Fatalf("expected persisted export scope MyExports, got %+v", health.Scopes["export"])
	}
	if strings.Contains(rec.Body.String(), base) {
		t.Fatalf("health response must not leak full absolute path: %s", rec.Body.String())
	}

	// 3. Random-offset write: write body at 4096, tail at 20480, backfill header at 0
	expected := make([]byte, 32768)
	for i := range expected {
		expected[i] = byte((i*31 + 7) % 251)
	}
	wantSum := sha256.Sum256(expected)

	rec = doReq(t, h2, http.MethodPost, "/local-api/writes", []byte(`{"scope":"export","name":"clip-01.mp4"}`), nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create write status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &created)

	for _, seg := range []struct {
		off  string
		data []byte
	}{
		{"4096", expected[4096:20480]},
		{"20480", expected[20480:]},
		{"0", expected[:4096]},
	} {
		rec = doReq(t, h2, http.MethodPut, "/local-api/writes/"+created.ID+"?offset="+seg.off, seg.data, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("put offset=%s status=%d body=%s", seg.off, rec.Code, rec.Body.String())
		}
	}

	rec = doReq(t, h2, http.MethodPost, "/local-api/writes/"+created.ID+"/commit", nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("commit status=%d body=%s", rec.Code, rec.Body.String())
	}
	var commit CommitResult
	_ = json.Unmarshal(rec.Body.Bytes(), &commit)
	if !commit.OK || commit.Size != int64(len(expected)) || commit.Token == "" {
		t.Fatalf("unexpected commit: %+v", commit)
	}

	// Verify zero .tmp residue
	entries, _ := os.ReadDir(exportDir)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("unexpected temp residue: %s", e.Name())
		}
	}

	// Verify export/exists reports exists: true
	rec = doReq(t, h2, http.MethodGet, "/local-api/export/exists?name=clip-01.mp4", nil, nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"exists":true`) {
		t.Fatalf("export/exists unexpected: %d %s", rec.Code, rec.Body.String())
	}

	// Verify full readback & Range 0-4095 readback match exact SHA-256
	rec = doReq(t, h2, http.MethodGet, "/local-api/files/"+commit.Token+"?scope=export", nil, nil)
	if rec.Code != http.StatusOK || sha256.Sum256(rec.Body.Bytes()) != wantSum {
		t.Fatalf("full readback mismatch: status=%d len=%d", rec.Code, rec.Body.Len())
	}
	rec = doReq(t, h2, http.MethodGet, "/local-api/files/"+commit.Token+"?scope=export", nil, map[string]string{"Range": "bytes=0-4095"})
	if rec.Code != http.StatusPartialContent || !bytes.Equal(rec.Body.Bytes(), expected[:4096]) {
		t.Fatalf("range readback mismatch: status=%d len=%d", rec.Code, rec.Body.Len())
	}
}

func TestWriteRejectsChangedExportGrant(t *testing.T) {
	data, err := os.ReadFile("../../../site/demo-apex-clip.mp4")
	if err != nil {
		t.Fatal(err)
	}
	first, next := t.TempDir(), t.TempDir()
	s, err := NewServer(Config{Token: "tok-143", DisableConfig: true, ExportDir: first})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	h := s.Handler()
	start := doReq(t, h, "POST", "/local-api/writes", []byte(`{"scope":"export","name":"demo.mp4"}`), nil)
	var write struct{ ID string }
	if start.Code != http.StatusCreated || json.Unmarshal(start.Body.Bytes(), &write) != nil || write.ID == "" {
		t.Fatalf("create write: %d %s", start.Code, start.Body.String())
	}
	url := "/local-api/writes/" + write.ID
	if r := doReq(t, h, "PUT", url+"?offset=0", data[:4096], nil); r.Code != http.StatusOK {
		t.Fatalf("initial write: %d %s", r.Code, r.Body.String())
	}
	if _, err := s.setScope(ScopeExport, next); err != nil {
		t.Fatal(err)
	}
	if r := doReq(t, h, "PUT", url+"?offset=4096", data[4096:8192], nil); r.Code != http.StatusForbidden {
		t.Fatalf("stale write: %d %s", r.Code, r.Body.String())
	}
	if r := doReq(t, h, "POST", url+"/commit", nil, nil); r.Code != http.StatusForbidden {
		t.Fatalf("stale commit: %d %s", r.Code, r.Body.String())
	}
	for _, dir := range []string{first, next} {
		if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
			t.Fatalf("files after rejected commit: %v %v", files, err)
		}
	}
}

func TestWriteAbortLockAndSecurityBoundaries(t *testing.T) {
	base := t.TempDir()
	exportDir := filepath.Join(base, "exports")
	watchDir := filepath.Join(base, "watch")
	outsideDir := filepath.Join(base, "outside")
	for _, d := range []string{exportDir, watchDir, outsideDir} {
		_ = os.MkdirAll(d, 0o755)
	}
	secretPath := filepath.Join(outsideDir, "secret.mp4")
	_ = os.WriteFile(secretPath, []byte("SECRET"), 0o644)
	_ = os.Symlink(secretPath, filepath.Join(exportDir, "escape.mp4"))

	srv, err := NewServer(Config{
		Addr:          "127.0.0.1:18794",
		Token:         "tok-143",
		DisableConfig: true,
		ExportDir:     exportDir,
		PickDirFunc: func(ctx context.Context, prompt string) (string, error) {
			return "", errPickerCancelled
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	_, _ = srv.scopes.Set(ScopeWatch, watchDir)
	h := srv.Handler()

	// Cancelled picker returns 200 { ok: false, cancelled: true }
	rec := doReq(t, h, http.MethodPost, "/local-api/pick-dir", []byte(`{"scope":"export"}`), nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"cancelled":true`) {
		t.Fatalf("expected cancelled response, got %d %s", rec.Code, rec.Body.String())
	}

	// Read-only watch scope rejects writes with 403 scope_read_only
	rec = doReq(t, h, http.MethodPost, "/local-api/writes", []byte(`{"scope":"watch","name":"a.mp4"}`), nil)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "scope_read_only") {
		t.Fatalf("watch write should be forbidden, got %d %s", rec.Code, rec.Body.String())
	}

	// Windows reserved names & traversal rejected with 403
	for _, bad := range []string{"CON.mp4", "NUL", "../evil.mp4", "clip.mp4.", "bad|name.mp4"} {
		body, _ := json.Marshal(map[string]string{"scope": "export", "name": bad})
		rec = doReq(t, h, http.MethodPost, "/local-api/writes", body, nil)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("name %q should be rejected 403, got %d %s", bad, rec.Code, rec.Body.String())
		}
	}

	// Symlink escape rejected on both write and read
	rec = doReq(t, h, http.MethodPost, "/local-api/writes", []byte(`{"scope":"export","name":"escape.mp4"}`), nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("symlink write should be 403, got %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, h, http.MethodGet, "/local-api/files/"+EncodeFileToken("escape.mp4")+"?scope=export", nil, nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("symlink read should be 403, got %d %s", rec.Code, rec.Body.String())
	}

	// Abort cleans up .tmp file
	rec = doReq(t, h, http.MethodPost, "/local-api/writes", []byte(`{"scope":"export","name":"cancel-me.mp4"}`), nil)
	var cr struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &cr)
	doReq(t, h, http.MethodPut, "/local-api/writes/"+cr.ID+"?offset=0", []byte("partial"), nil)
	rec = doReq(t, h, http.MethodDelete, "/local-api/writes/"+cr.ID, nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("abort status=%d", rec.Code)
	}
	entries, _ := os.ReadDir(exportDir)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("temp file left behind after abort: %s", e.Name())
		}
	}

	// Simulated lock error maps to 423 file_locked and leaks no paths; os.ErrPermission maps to 403 dir_not_writable
	for _, tc := range []struct {
		name       string
		replaceErr error
		wantStatus int
		wantCode   string
	}{
		{"locked", errLocked, http.StatusLocked, "file_locked"},
		{"perm", os.ErrPermission, http.StatusForbidden, "dir_not_writable"},
	} {
		srvErr, _ := NewServer(Config{
			Addr:          "127.0.0.1:18794",
			Token:         "tok-143",
			DisableConfig: true,
			ExportDir:     exportDir,
			ReplaceFunc:   func(src, dst string) error { return tc.replaceErr },
		})
		he := srvErr.Handler()
		r1 := doReq(t, he, http.MethodPost, "/local-api/writes", []byte(`{"scope":"export","name":"err-case.mp4"}`), nil)
		var c1 struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal(r1.Body.Bytes(), &c1)
		doReq(t, he, http.MethodPut, "/local-api/writes/"+c1.ID+"?offset=0", []byte("abc"), nil)
		r2 := doReq(t, he, http.MethodPost, "/local-api/writes/"+c1.ID+"/commit", nil, nil)
		if r2.Code != tc.wantStatus || !strings.Contains(r2.Body.String(), tc.wantCode) {
			t.Fatalf("%s: got %d %s, want %d %s", tc.name, r2.Code, r2.Body.String(), tc.wantStatus, tc.wantCode)
		}
		if strings.Contains(r2.Body.String(), exportDir) {
			t.Fatalf("%s: error leaked absolute path: %s", tc.name, r2.Body.String())
		}
		srvErr.Close()
	}
}
