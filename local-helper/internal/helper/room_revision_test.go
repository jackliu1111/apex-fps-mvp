package helper

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRecordingDirectoryRequiresNativeSelection(t *testing.T) {
	old := t.TempDir()
	next := t.TempDir()
	root := t.TempDir()
	config := filepath.Join(root, "helper.json")
	data, _ := json.Marshal(map[string]any{"scopes": map[string]string{"room-auto-cut": old, "watch": old}})
	if err := os.WriteFile(config, data, 0600); err != nil {
		t.Fatal(err)
	}
	picks := 0
	s, err := NewServer(Config{Token: "tok-143", ConfigPath: config, PickDirFunc: func(_ context.Context, prompt string) (string, error) {
		picks++
		if prompt != "选择只读录像监听目录" {
			t.Errorf("untrusted prompt %q", prompt)
		}
		return next, nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	h := s.Handler()
	for _, scope := range []string{"watch", "export", "room-cache", "room-auto-cut"} {
		body, _ := json.Marshal(map[string]string{"path": old})
		if rec := doReq(t, h, "POST", "/local-api/scopes/"+scope, body, nil); rec.Code < 400 {
			t.Fatalf("raw path accepted for %s", scope)
		}
	}
	for _, path := range []string{"files?scope=watch", "files?scope=room-auto-cut", "watch?scope=room-auto-cut", "watch?scope=watch", "offline-cuts"} {
		if got := doReq(t, h, "GET", "/local-api/"+path, nil, nil); got.Code < 400 {
			t.Fatalf("allowed stale endpoint %s", path)
		}
	}
	for _, tc := range []struct{ path, body string }{
		{"room-auto-cut/open", "{}"},
		{"pick-dir", `{"scope":"room-auto-cut"}`},
		{"writes", `{"scope":"room-auto-cut","relPath":"ApexLocalCut/legacy.mp4"}`},
		{"writes", `{"scope":"watch","name":"candidate.mp4"}`},
	} {
		if got := doReq(t, h, "POST", "/local-api/"+tc.path, []byte(tc.body), nil); got.Code < 400 {
			t.Fatalf("old grant still permits %s", tc.path)
		}
	}
	if picks != 0 {
		t.Fatalf("unexpected picker %d", picks)
	}
	health := doReq(t, h, "GET", "/local-api/health", nil, nil)
	var view HealthResponse
	if json.Unmarshal(health.Body.Bytes(), &view) != nil || view.Scopes["watch"].Configured || view.Scopes["roomAutoCut"].Configured {
		t.Fatalf("old scope enlarged on upgrade: %s", health.Body)
	}
	pick := doReq(t, h, "POST", "/local-api/pick-dir", []byte(`{"scope":"watch","prompt":"not the real prompt"}`), nil)
	var picked scopeChoice
	if pick.Code != http.StatusOK || json.Unmarshal(pick.Body.Bytes(), &picked) != nil || picks != 1 || picked.Name != filepath.Base(next) || picked.Scopes["watch"].Revision == nil {
		t.Fatalf("native watch selection: %d %s", pick.Code, pick.Body)
	}
	for _, path := range []string{"health", "pair/auto"} {
		verb := "POST"
		if path == "health" {
			verb = "GET"
		}
		got := doReq(t, h, verb, "/local-api/"+path, nil, map[string]string{"X-Apex-Helper-Pair": "1"})
		var paired HealthResponse
		if got.Code != 200 || json.Unmarshal(got.Body.Bytes(), &paired) != nil || paired.Scopes["watch"].Revision == nil || *paired.Scopes["watch"].Revision != *picked.Scopes["watch"].Revision || strings.Contains(got.Body.String(), next) {
			t.Fatalf("incoherent scope snapshot at %s", path)
		}
	}
	if got := doReq(t, h, "GET", "/local-api/health", nil, map[string]string{"X-Helper-Token": ""}); strings.Contains(got.Body.String(), "revision") {
		t.Fatal("unauthenticated health exposed directory revision")
	}
	if entries, err := os.ReadDir(old); err != nil || len(entries) != 0 {
		t.Fatalf("unexpected writes in legacy folder %v: %v", entries, err)
	}
}

func TestWatchRejectsOverlappingWriteGrants(t *testing.T) {
	root := t.TempDir()
	sub := filepath.Join(root, "Recordings")
	if err := os.Mkdir(sub, 0700); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(t.TempDir(), "helper.json")
	s, err := NewServer(Config{Token: "tok-143", ConfigPath: config, WatchDir: root, ExportDir: root})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if s.scopeSnapshot()["export"].Configured {
		t.Fatal("overlapping export grant still advertised")
	}
	if w := doReq(t, s.Handler(), "POST", "/local-api/writes", []byte(`{"scope":"export","name":"unsafe.mp4"}`), nil); w.Code != 403 {
		t.Fatalf("write returned %d", w.Code)
	}
	for _, scope := range []string{ScopeExport, ScopeRoomCache} {
		if _, err := s.setScope(scope, sub); err != errFolderOverlap {
			t.Fatalf("scope %s got %v", scope, err)
		}
	}
	if entries, err := os.ReadDir(sub); err != nil || len(entries) > 0 {
		t.Fatal("watch folder modified", entries, err)
	}
	out := t.TempDir()
	if _, err := s.setScope(ScopeExport, out); err != nil {
		t.Fatal(err)
	}
	if _, err := s.setScope(ScopeWatch, out); err != errFolderOverlap {
		t.Fatal("new watch under output allowed", err)
	}
}

func TestWatchProtectsDirectoryAliases(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "Recordings")
	sub := filepath.Join(root, "Inside")
	if err := os.MkdirAll(sub, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(base, "recordings")
	left, _ := os.Stat(root)
	right, err := os.Stat(alias)
	if err != nil || !os.SameFile(left, right) {
		if err := os.Symlink(root, alias); err != nil {
			t.Skip("no directory alias", err)
		}
	}
	cfg := Config{Token: "tok-143", ConfigPath: filepath.Join(t.TempDir(), "helper.json"), WatchDir: root, ExportDir: alias, RoomCacheDir: filepath.Join(alias, "Inside")}
	for start := 0; start < 2; start++ {
		s, err := NewServer(cfg)
		if err != nil {
			t.Fatal(err)
		}
		test := func() {
			defer s.Close()
			for _, scope := range []string{ScopeExport, ScopeRoomCache} {
				for _, d := range []string{alias, filepath.Join(alias, "Inside")} {
					if _, err := s.setScope(scope, d); err != errFolderOverlap {
						t.Errorf("%d: %s alias %s accepted: %v", start, scope, d, err)
					}
				}
				if _, err := s.scopes.Get(scope); err != errScopeReadOnly {
					t.Errorf("%d: %s writable: %v", start, scope, err)
				}
			}
			if w := doReq(t, s.Handler(), "POST", "/local-api/writes", []byte(`{"scope":"export","name":"unsafe.txt"}`), nil); w.Code != 403 {
				t.Errorf("%d: export status %d", start, w.Code)
			}
			if entries, err := os.ReadDir(sub); err != nil || len(entries) > 0 {
				t.Errorf("read-only directory changed: %v %v", entries, err)
			}
		}
		test()
		cfg.WatchDir, cfg.ExportDir, cfg.RoomCacheDir = "", "", ""
	}
	if !recordingFolderOverlap(filepath.Join(alias, "Inside"), root) {
		t.Fatal("parent alias permitted")
	}
}

func TestWatchRejectsRepointedOutput(t *testing.T) {
	base := t.TempDir()
	root, out := filepath.Join(base, "Recordings"), filepath.Join(base, "Exports")
	for _, p := range []string{root, out, filepath.Join(root, "Sub")} {
		if err := os.Mkdir(p, 0700); err != nil {
			t.Fatal(err)
		}
	}
	config := filepath.Join(t.TempDir(), "helper.json")
	s, err := NewServer(Config{Token: "tok-143", WatchDir: root, ExportDir: out, ConfigPath: config})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := os.Rename(out, out+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "Sub"), out); err != nil {
		t.Skip("no directory links", err)
	}
	if w := doReq(t, s.Handler(), "POST", "/local-api/writes", []byte(`{"scope":"export","name":"unsafe.txt"}`), nil); w.Code != 403 {
		t.Fatalf("write status %d", w.Code)
	}
	if scope := NewScopeStore(config).StatusMap()["export"]; scope.Configured {
		t.Fatal("repointed scope reauthorized on restart")
	}
	if entries, err := os.ReadDir(filepath.Join(root, "Sub")); err != nil || len(entries) > 0 {
		t.Fatal(entries, err)
	}
}

func TestWatchMissingQueueRequiresFreshSelection(t *testing.T) {
	for _, loseGrant := range []bool{false, true} {
		root := t.TempDir()
		data, err := os.ReadFile("../../../tests/fixtures/recordings-v1/B.mp4")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "B.mp4"), data, 0600); err != nil {
			t.Fatal(err)
		}
		config := filepath.Join(t.TempDir(), "helper.json")
		s, err := NewServer(Config{WatchDir: root, ConfigPath: config})
		if err != nil {
			t.Fatal(err)
		}
		first := s.offline.TrayStatus()
		s.Close()
		if !first.Enabled || len(first.Jobs) != 1 {
			t.Fatal("watch setup", first)
		}
		if err := os.Rename(config+".recordings.json", config+".recordings.original"); err != nil {
			t.Fatal(err)
		}
		if loseGrant {
			grants, err := filepath.Glob(filepath.Join(filepath.Dir(config), ".offline-grant-*"))
			if err != nil || len(grants) != 1 {
				t.Fatal(grants, err)
			}
			if err := os.Rename(grants[0], config+".original-authorization"); err != nil {
				t.Fatal(err)
			}
		}
		reloaded, err := NewServer(Config{ConfigPath: config})
		if err != nil {
			t.Fatal(err)
		}
		defer reloaded.Close()
		if old := reloaded.offline.TrayStatus(); old.Enabled || len(old.Jobs) != 0 {
			t.Fatal("reopened without queue evidence", old)
		}
		if _, err := reloaded.setScope(ScopeWatch, root); err != nil {
			t.Fatal(err)
		}
		next := reloaded.offline.TrayStatus()
		if !next.Enabled || len(next.Jobs) != 1 || first.Jobs[0].ID == next.Jobs[0].ID || next.Jobs[0].Status != "unanalyzed" {
			t.Fatal("explicit selection did not start fresh", next)
		}
	}
}

func TestWatchDoesNotContainHelperState(t *testing.T) {
	root := t.TempDir()
	config := filepath.Join(root, "State", "helper.json")
	store := NewScopeStore(config)
	if _, err := store.Set(ScopeWatch, root); err != errFolderOverlap {
		t.Fatal("allowed configuration inside watch", err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatal("created state in watch", entries, err)
	}
	for _, dir := range []string{config + ".staging", filepath.Join(config+".analysis", "other"), config + ".room-uploads"} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if _, err := store.Set(ScopeWatch, dir); err != errFolderOverlap {
			t.Fatal("allowed private helper state as watch", err)
		}
	}
	sibling := filepath.Join(root, "State", "Recordings")
	if err := os.Mkdir(sibling, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Set(ScopeWatch, sibling); err != nil {
		t.Fatal("rejected unrelated recording directory", err)
	}
}

func TestWatchDamagedCheckpointRequiresNewGrant(t *testing.T) {
	dir := t.TempDir()
	config := filepath.Join(dir, "helper.json")
	root := t.TempDir()
	s, err := NewServer(Config{ConfigPath: config, WatchDir: root})
	if err != nil {
		t.Fatal(err)
	}
	first := s.offline.TrayStatus()
	s.Close()
	damaged := []byte(`{"Enabled":`)
	if err := os.WriteFile(config+".recordings.json", damaged, 0600); err != nil {
		t.Fatal(err)
	}
	s, err = NewServer(Config{ConfigPath: config})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if s.offline.TrayStatus().Enabled || s.scopeSnapshot()["watch"].Configured {
		t.Fatal("corrupt queue reopened")
	}
	if _, err := s.setScope(ScopeWatch, root); err != nil {
		t.Fatal(err)
	}
	if refreshed := s.offline.TrayStatus(); !refreshed.Enabled || refreshed.WatchRevision <= first.WatchRevision {
		t.Fatal("no new grant", refreshed)
	}
	backup, err := filepath.Glob(filepath.Join(dir, ".recordings-damaged-*.json"))
	if err != nil || len(backup) != 1 {
		t.Fatal("no backup", backup, err)
	}
	if data, err := os.ReadFile(backup[0]); err != nil || string(data) != string(damaged) {
		t.Fatal("damaged checkpoint modified", err)
	}
}
