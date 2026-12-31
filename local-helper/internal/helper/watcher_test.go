package helper

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRecursiveWatchListRangeAndSymlinkBlocking(t *testing.T) {
	h := newOfflineTest(t)
	src := h.add("2026-12/2026-12-25_match_胜.mp4")
	payload, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{"_recording_obs/raw.mkv", "highlights/hl.mp4", "2026-12/clip_击杀1.mp4", "ApexLocalCut/saved.mp4"} {
		h.add(rel)
	}
	outside := newOfflineTest(t)
	secret := outside.add("secret.mp4")
	_ = os.Symlink(secret, filepath.Join(h.root, "2026-12", "link.mp4"))
	_ = os.Symlink(outside.root, filepath.Join(h.root, "linkdir"))
	srv, err := NewServer(Config{Token: "tok-143", ConfigPath: h.config, WatchDir: h.root})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	routes := srv.Handler()
	res := doReq(t, routes, "GET", "/local-api/recordings", nil, nil)
	var state recordingView
	if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &state) != nil || len(state.Jobs) != 1 || state.Jobs[0].Name != filepath.Base(src) || state.Jobs[0].Status != "unanalyzed" || strings.Contains(res.Body.String(), "2026-12/") {
		t.Fatalf("nested recording list: %d %s", res.Code, res.Body)
	}
	id := state.Jobs[0].ID
	source := fmt.Sprintf("/local-api/recordings/%s/source?watchRevision=%d", id, state.WatchRevision)
	res = doReq(t, routes, "GET", source, nil, map[string]string{"Range": "bytes=4-15"})
	if res.Code != http.StatusPartialContent || !bytes.Equal(res.Body.Bytes(), payload[4:16]) {
		t.Fatal("incorrect recording range", res.Code)
	}
	for _, evil := range []string{"2026-12/link.mp4", "linkdir/secret.mp4", "../outside/secret.mp4", "2026-12/2026-12-25_match_胜.mp4"} {
		token := EncodeRelPathToken(evil)
		for _, url := range []string{"/local-api/files/" + token + "?scope=watch", strings.Replace(source, id, token, 1)} {
			res := doReq(t, routes, "GET", url, nil, nil)
			if res.Code != 403 && res.Code != 409 {
				t.Fatalf("raw path token %q accepted: %d", evil, res.Code)
			}
		}
	}
	res = doReq(t, routes, "DELETE", "/local-api/files/"+id+"?scope=watch", nil, nil)
	if res.Code != 403 || !strings.Contains(res.Body.String(), "scope_read_only") {
		t.Fatal("watch permitted deletion", res.Code)
	}
	if data, err := os.ReadFile(src); err != nil || !bytes.Equal(data, payload) {
		t.Fatal("source changed")
	}
}

func TestRecordingEventsAndDirectoryRevision(t *testing.T) {
	a, b := newOfflineTest(t), newOfflineTest(t)
	a.addFixture("a/A.mp4", "A.mp4")
	b.addFixture("b/B.mp4", "B.mp4")
	s, err := NewServer(Config{
		Addr: "127.0.0.1:0", Token: "tok-sse", ConfigPath: a.config, WatchDir: a.root,
		PickDirFunc: func(context.Context, string) (string, error) { return b.root, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ln, addr, err := s.Listen()
	if err != nil {
		t.Fatal(err)
	}
	api := &http.Server{Handler: s.Handler()}
	go api.Serve(ln)
	defer api.Close()
	client := &http.Client{Timeout: 20 * time.Second}
	const site = "https://www.fpslocalcut.top"
	const room = "https://review.fpslocalcut.top"
	request := func(origin, method, path, body string, code int) *http.Response {
		t.Helper()
		req, err := http.NewRequest(method, "http://"+addr+"/local-api/"+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", origin)
		req.Header.Set("X-Helper-Token", "tok-sse")
		if strings.Contains(path, "/source") {
			req.Header.Set("Range", "bytes=500-1599")
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != code || resp.Header.Get("Access-Control-Allow-Origin") != origin {
			defer resp.Body.Close()
			data, _ := io.ReadAll(resp.Body)
			t.Fatalf("origin=%s %s %s: %d %q", origin, method, path, resp.StatusCode, data)
		}
		return resp
	}
	snapshot := func(scanner *bufio.Scanner) recordingView {
		t.Helper()
		for scanner.Scan() {
			if !strings.HasPrefix(scanner.Text(), "data: ") {
				continue
			}
			var view recordingView
			if err := json.Unmarshal(scanner.Bytes()[6:], &view); err != nil || len(view.Jobs) != 1 {
				t.Fatalf("invalid SSE %s: %v", scanner.Text(), err)
			}
			return view
		}
		t.Fatal("SSE disconnected", scanner.Err())
		return recordingView{}
	}
	var streams []*bufio.Scanner
	for _, origin := range []string{site, room} {
		live := request(origin, "GET", "recordings/events", "", 200)
		defer live.Body.Close()
		streams = append(streams, bufio.NewScanner(live.Body))
	}
	first, other := snapshot(streams[0]), snapshot(streams[1])
	if first.Jobs[0].Name != "A.mp4" || first.Jobs[0] != other.Jobs[0] || first.WatchRevision == 0 || first.WatchRevision != other.WatchRevision {
		t.Fatal("origins disagreed on initial recording", first, other)
	}
	oldURL := fmt.Sprintf("recordings/%s/source?watchRevision=%d", first.Jobs[0].ID, first.WatchRevision)
	data, err := os.ReadFile("../../../tests/fixtures/recordings-v1/A.mp4")
	if err != nil {
		t.Fatal(err)
	}
	for _, origin := range []string{site, room} {
		resp := request(origin, "GET", oldURL, "", 206)
		chunk, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil || !bytes.Equal(data[500:1600], chunk) {
			t.Fatal("bad source range", origin, err)
		}
	}
	if err := s.offline.Pause(); err != nil {
		t.Fatal(err)
	}
	for _, scanner := range streams {
		if !snapshot(scanner).Paused {
			t.Fatal("tray pause not observed")
		}
	}
	pick := request(room, "POST", "pick-dir", `{"scope":"watch"}`, 200)
	pick.Body.Close()
	var current recordingView
	for _, scanner := range streams {
		current = snapshot(scanner)
		if current.WatchRevision != first.WatchRevision+1 || current.Paused || current.Jobs[0].Name != "B.mp4" || current.Jobs[0].ID == first.Jobs[0].ID {
			t.Fatal("stale view after directory change", current)
		}
	}
	t.Logf("two open origins, same folder name: %s revision=%d -> %s revision=%d", first.Jobs[0].Name, first.WatchRevision, current.Jobs[0].Name, current.WatchRevision)
	for _, origin := range []string{site, room} {
		request(origin, "GET", oldURL, "", 409).Body.Close()
		request(origin, "GET", fmt.Sprintf("recordings/%s/source?watchRevision=%d", first.Jobs[0].ID, current.WatchRevision), "", 409).Body.Close()
		request(origin, "POST", "recordings", fmt.Sprintf(`{"action":"analyze","id":%q,"watchRevision":%d}`, first.Jobs[0].ID, first.WatchRevision), 409).Body.Close()
		request(origin, "GET", fmt.Sprintf("recordings/%s/source?watchRevision=%d", current.Jobs[0].ID, current.WatchRevision), "", 206).Body.Close()
	}
}

func TestWatchGrantSurvivesFailedPickAndRejectsReplacedDirectory(t *testing.T) {
	a, b := newOfflineTest(t), newOfflineTest(t)
	a.add("A.mp4")
	a.launch(offlineNeverRun(t))
	view := a.queue.TrayStatus()
	current, err := a.queue.Recording(view.Jobs[0].ID, view.WatchRevision)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(a.config+".tmp", 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := a.scopes.Set(ScopeWatch, b.root); err == nil || !current.Valid() {
		t.Fatal("failed native selection changed active watch")
	}
	if err := os.Rename(a.root, a.root+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(a.root, 0700); err != nil {
		t.Fatal(err)
	}
	a.add("A.mp4")
	if _, err := a.queue.Recording(current.ID, current.WatchRevision); err == nil || current.Valid() {
		t.Fatal("replaced directory retained consent")
	}
	if v := a.queue.TrayStatus(); v.Enabled || v.Jobs[0].Status != "unavailable" {
		t.Fatal("replaced directory must stop active jobs", v)
	}
}

func TestWatchGrantExplicitReselectionAfterRestart(t *testing.T) {
	h := newOfflineTest(t)
	h.addFixture("A.mp4", "A.mp4")
	open := func() *Server {
		t.Helper()
		s, err := NewServer(Config{
			Token: "tok-reselect", ConfigPath: h.config, WatchDir: h.root,
			PickDirFunc: func(context.Context, string) (string, error) { return h.root, nil },
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(s.Close)
		return s
	}
	s := open()
	first := s.offline.TrayStatus()
	if !first.Enabled || len(first.Jobs) != 1 {
		t.Fatal("missing original history", first)
	}
	s.Close()
	grants, err := filepath.Glob(filepath.Join(filepath.Dir(h.config), ".offline-grant-*"))
	if err != nil || len(grants) != 1 {
		t.Fatal("unexpected consent files", grants, err)
	}
	if err := os.Remove(grants[0]); err != nil {
		t.Fatal(err)
	}
	oldID := first.Jobs[0].ID
	for i := 0; i < 2; i++ {
		s = open()
		state := s.offline.TrayStatus()
		if state.Enabled {
			t.Fatal("restart restored invalid authorization", state)
		}
		if _, err := s.offline.Recording(oldID, first.WatchRevision); err == nil {
			t.Fatal("lost authorization still permits read")
		}
		if i == 0 {
			s.Close()
		}
	}
	if _, cancelled, err := s.PickDirectory(context.Background(), ScopeWatch, ""); cancelled || err != nil {
		t.Fatal("reselect", cancelled, err)
	}
	reselected := s.offline.TrayStatus()
	if !reselected.Enabled || len(reselected.Jobs) != 1 || reselected.Jobs[0].Status != "unanalyzed" ||
		reselected.WatchRevision <= first.WatchRevision || reselected.Jobs[0].ID == oldID {
		t.Fatalf("reselecting same directory must create fresh authorization, got %+v", reselected)
	}
	if _, err := s.offline.Recording(oldID, first.WatchRevision); err == nil {
		t.Fatal("renewed consent revived revoked URL")
	}
	if current, err := s.offline.Recording(reselected.Jobs[0].ID, reselected.WatchRevision); err != nil || current.StoppedAtMs != 0 {
		t.Fatal("renewed history must be readable and ineligible for automation", err)
	}
	s.Close()
	s = open()
	restored := s.offline.TrayStatus()
	if !restored.Enabled || restored.WatchRevision != reselected.WatchRevision || len(restored.Jobs) != 1 || restored.Jobs[0] != reselected.Jobs[0] {
		t.Fatal("restarting with explicit same --watch-dir lost fresh consent", restored)
	}
	t.Logf("missing grant -> two disabled restarts -> native same path pick revision %d -> %d -> stable restart", first.WatchRevision, restored.WatchRevision)
}
