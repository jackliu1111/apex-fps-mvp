package helper

import (
	"bufio"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRecursiveWatchListRangeAndSymlinkBlocking(t *testing.T) {
	base := t.TempDir()
	watchDir := filepath.Join(base, "EVO 录像")
	nestedDir := filepath.Join(watchDir, "2026-12")
	ignoredObs := filepath.Join(watchDir, "_recording_obs")
	ignoredHL := filepath.Join(watchDir, "highlights")
	outsideDir := filepath.Join(base, "outside")
	for _, d := range []string{nestedDir, ignoredObs, ignoredHL, outsideDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	payload := []byte("0123456789ABCDEF-nested-evo-recording-payload")
	nestedFile := filepath.Join(nestedDir, "2026-12-25_match_胜.mp4")
	if err := os.WriteFile(nestedFile, payload, 0o644); err != nil {
		t.Fatal(err)
	}
	// Ignored files must not be listed
	_ = os.WriteFile(filepath.Join(ignoredObs, "raw.mkv"), []byte("obs-tmp"), 0o644)
	_ = os.WriteFile(filepath.Join(ignoredHL, "hl.mp4"), []byte("hl"), 0o644)
	_ = os.WriteFile(filepath.Join(nestedDir, "clip_击杀1.mp4"), []byte("evo-hl"), 0o644)
	// Symlink escape inside nested subdir must be skipped & blocked
	secretFile := filepath.Join(outsideDir, "secret.mp4")
	_ = os.WriteFile(secretFile, []byte("SECRET"), 0o644)
	_ = os.Symlink(secretFile, filepath.Join(nestedDir, "link.mp4"))
	_ = os.Symlink(outsideDir, filepath.Join(watchDir, "linkdir"))

	srv, err := NewServer(Config{
		Addr:          "127.0.0.1:18794",
		Token:         "tok-143",
		DisableConfig: true,
		WatchDir:      watchDir,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	defer srv.Close()
	h := srv.Handler()

	// 1. List files finds nested Chinese MP4 and excludes ignored/symlink entries
	rec := doReq(t, h, http.MethodGet, "/local-api/files?scope=watch", nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list watch files status=%d body=%s", rec.Code, rec.Body.String())
	}
	var listed struct {
		OK    bool        `json:"ok"`
		Name  string      `json:"name"`
		Files []FileEntry `json:"files"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listed); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listed.Files) != 1 || listed.Files[0].RelPath != "2026-12/2026-12-25_match_胜.mp4" || !listed.Files[0].Ready {
		t.Fatalf("unexpected watch listing: %+v", listed.Files)
	}

	// 2. Range read of nested file works accurately
	tok := listed.Files[0].Token
	rec = doReq(t, h, http.MethodGet, "/local-api/files/"+tok+"?scope=watch", nil, map[string]string{"Range": "bytes=4-15"})
	if rec.Code != http.StatusPartialContent || !bytes.Equal(rec.Body.Bytes(), payload[4:16]) {
		t.Fatalf("nested range read failed: status=%d body=%q", rec.Code, rec.Body.String())
	}

	// 3. Symlink file, symlink parent dir, and traversal tokens are rejected 403
	for _, evilRel := range []string{"2026-12/link.mp4", "linkdir/secret.mp4", "../outside/secret.mp4"} {
		evilTok := EncodeRelPathToken(evilRel)
		rec = doReq(t, h, http.MethodGet, "/local-api/files/"+evilTok+"?scope=watch", nil, nil)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("evil rel %q should be 403, got %d %s", evilRel, rec.Code, rec.Body.String())
		}
	}

	// 4. Read-only watch scope rejects writes & deletes
	rec = doReq(t, h, http.MethodDelete, "/local-api/files/"+tok+"?scope=watch", nil, nil)
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "scope_read_only") {
		t.Fatalf("delete on watch scope should be 403, got %d %s", rec.Code, rec.Body.String())
	}
}

func TestWatchSSEReceivesNestedReadyAndDirectorySwitchSnapshot(t *testing.T) {
	base := t.TempDir()
	dirA := filepath.Join(base, "WatchA")
	dirB := filepath.Join(base, "WatchB")
	_ = os.MkdirAll(filepath.Join(dirA, "2026-12"), 0o755)
	_ = os.MkdirAll(dirB, 0o755)

	srv, err := NewServer(Config{
		Addr:          "127.0.0.1:0",
		Token:         "tok-sse",
		DisableConfig: true,
		WatchDir:      dirA,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	ln, actualAddr, err := srv.Listen()
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewUnstartedServer(srv.Handler())
	ts.Listener = ln
	ts.Start()
	defer ts.Close()

	client := &http.Client{Timeout: 10 * time.Second}
	req, _ := http.NewRequest(http.MethodGet, "http://"+actualAddr+"/local-api/watch?scope=watch&token=tok-sse", nil)
	req.Header.Set("Origin", "https://www.fpslocalcut.top")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("open SSE: %v", err)
	}
	defer resp.Body.Close()

	type sseMsg struct {
		event string
		data  string
	}
	msgCh := make(chan sseMsg, 32)
	go func() {
		scanner := bufio.NewScanner(resp.Body)
		var curEvent string
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "event:") {
				curEvent = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			} else if strings.HasPrefix(line, "data:") {
				msgCh <- sseMsg{event: curEvent, data: strings.TrimSpace(strings.TrimPrefix(line, "data:"))}
			}
		}
	}()

	// 1. Expect initial snapshot for WatchA
	select {
	case m := <-msgCh:
		if m.event != "snapshot" || !strings.Contains(m.data, `"name":"WatchA"`) {
			t.Fatalf("unexpected initial SSE: %+v", m)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for initial snapshot")
	}

	// 2. Write new video inside nested 2026-12 subdir -> expect ready event
	newFile := filepath.Join(dirA, "2026-12", "match-new.mp4")
	if err := os.WriteFile(newFile, []byte("new-video-content"), 0o644); err != nil {
		t.Fatal(err)
	}

	gotReady := false
	deadline := time.After(4 * time.Second)
	for !gotReady {
		select {
		case m := <-msgCh:
			if m.event == "file" && strings.Contains(m.data, `"type":"ready"`) && strings.Contains(m.data, `2026-12/match-new.mp4`) {
				gotReady = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for nested file ready SSE event")
		}
	}

	// 3. Switch watch dir to WatchB -> expect fresh snapshot event
	swBody, _ := json.Marshal(map[string]string{"path": dirB})
	swReq, _ := http.NewRequest(http.MethodPost, "http://"+actualAddr+"/local-api/scopes/watch", bytes.NewReader(swBody))
	swReq.Header.Set("Origin", "https://www.fpslocalcut.top")
	swReq.Header.Set("X-Helper-Token", "tok-sse")
	swReq.Header.Set("Content-Type", "application/json")
	swResp, err := client.Do(swReq)
	if err != nil || swResp.StatusCode != http.StatusOK {
		t.Fatalf("switch watch dir failed: err=%v resp=%v", err, swResp)
	}
	swResp.Body.Close()

	gotSwitchSnap := false
	deadline2 := time.After(3 * time.Second)
	for !gotSwitchSnap {
		select {
		case m := <-msgCh:
			if m.event == "snapshot" && strings.Contains(m.data, `"name":"WatchB"`) {
				gotSwitchSnap = true
			}
		case <-deadline2:
			t.Fatal("timed out waiting for WatchB switch snapshot")
		}
	}
}
