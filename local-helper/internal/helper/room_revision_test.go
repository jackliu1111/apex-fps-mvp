package helper

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func revisionServer(t *testing.T) (*Server, string, string) {
	t.Helper()
	a, b := newOfflineTest(t), newOfflineTest(t)
	a.add("same.mp4")
	b.add("same.mp4")
	b.add("private.mp4")
	s, err := NewServer(Config{
		Addr: "127.0.0.1:18794", Token: "tok-143", ConfigPath: a.config, RoomAutoCutDir: a.root,
		PickDirFunc: func(context.Context, string) (string, error) { return b.root, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s, a.root, b.root
}

func assertRoomRevision(t *testing.T, res *httptest.ResponseRecorder, want uint64) {
	t.Helper()
	var view struct {
		Scopes map[string]struct {
			Name     string
			Revision *uint64
		}
	}
	if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &view) != nil {
		t.Fatal("could not read helper scope snapshot", res.Code)
	}
	room := view.Scopes["roomAutoCut"]
	if room.Name != "Recordings" || room.Revision == nil || *room.Revision != want {
		t.Fatalf("room folder snapshot missing revision %d or selected name", want)
	}
	for key, scope := range view.Scopes {
		if key != "roomAutoCut" && scope.Revision != nil {
			t.Errorf("room revision appeared on %s", key)
		}
	}
}

func TestRoomCutRevisionSnapshots(t *testing.T) {
	s, a, _ := revisionServer(t)
	h := s.Handler()
	assertRoomRevision(t, doReq(t, h, "GET", "/local-api/health", nil, nil), 0)
	assertRoomRevision(t, doReq(t, h, "POST", "/local-api/pair/auto", nil, map[string]string{"X-Apex-Helper-Pair": "1", "X-Helper-Token": ""}), 0)
	assertRoomRevision(t, doReq(t, h, "POST", "/local-api/pair/verify", nil, nil), 0)
	assertRoomRevision(t, doReq(t, h, "POST", "/local-api/pick-dir", []byte(`{"scope":"room-auto-cut"}`), nil), 1)
	body, _ := json.Marshal(map[string]string{"path": a})
	assertRoomRevision(t, doReq(t, h, "POST", "/local-api/scopes/room-auto-cut", body, nil), 2)
	assertRoomRevision(t, doReq(t, h, "GET", "/local-api/health", nil, nil), 2)
	if r := doReq(t, h, "GET", "/local-api/health", nil, map[string]string{"X-Helper-Token": ""}); strings.Contains(r.Body.String(), "revision") {
		t.Fatal("unauthenticated health exposed a directory revision")
	}
}

func revisionRequest(h http.Handler, method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "http://127.0.0.1:18794/local-api/"+path, strings.NewReader(body))
	req.Header.Set("X-Helper-Token", "tok-143")
	req.Header.Set("Origin", offlineTestOrigin)
	if strings.HasPrefix(path, "watch?") {
		ctx, cancel := context.WithCancel(req.Context())
		cancel()
		req = req.WithContext(ctx)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestRoomCutRevisionGuardsEveryRoomOperation(t *testing.T) {
	s, _, b := revisionServer(t)
	h := s.Handler()
	if _, err := s.setScope(ScopeRoomAutoCut, b); err != nil {
		t.Fatal(err)
	}
	if _, err := EnsureRoomAutoCutOutputDir(b); err != nil {
		t.Fatal(err)
	}
	const rel = "ApexLocalCut/private.json"
	private := filepath.Join(b, filepath.FromSlash(rel))
	if err := os.WriteFile(private, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	operations := []struct{ method, path, body string }{
		{"POST", "room-auto-cut/open?cutRevision=", ""},
		{"GET", "room-auto-cut/exists?path=" + rel + "&cutRevision=", ""},
		{"GET", "files?scope=room-auto-cut&cutRevision=", ""},
		{"GET", "watch?scope=room-auto-cut&cutRevision=", ""},
		{"GET", "files/" + EncodeRelPathToken("same.mp4") + "?scope=room-auto-cut&cutRevision=", ""},
		{"POST", "writes?cutRevision=", `{"scope":"room-auto-cut","relPath":"ApexLocalCut/room.json"}`},
		{"DELETE", "files/" + EncodeRelPathToken(rel) + "?scope=room-auto-cut&cutRevision=", ""},
	}
	check := func(rev, want string) {
		t.Helper()
		for _, op := range operations {
			rec := revisionRequest(h, op.method, op.path+rev, op.body)
			var result apiError
			if rec.Code != 409 || json.Unmarshal(rec.Body.Bytes(), &result) != nil || result.Code != want {
				t.Errorf("%s %s expected 409 %s, got %d %s", op.method, op.path, want, rec.Code, result.Code)
			}
		}
	}
	check("0", "room_folder_changed")
	for _, op := range operations {
		path := strings.TrimSuffix(strings.TrimSuffix(op.path, "&cutRevision="), "?cutRevision=")
		rec := revisionRequest(h, op.method, path, op.body)
		if rec.Code != 409 || !strings.Contains(rec.Body.String(), "room_folder_changed") {
			t.Errorf("legacy request reached a new folder: %s %s status %d", op.method, path, rec.Code)
		}
	}
	const saved = "ApexLocalCut/done.mp4"
	recording, err := os.ReadFile(filepath.Join(b, "same.mp4"))
	if err != nil || os.WriteFile(filepath.Join(b, saved), recording, 0600) != nil {
		t.Fatal("cannot prepare saved recording", err)
	}
	read := "files/" + EncodeRelPathToken(saved) + "?scope=room-auto-cut"
	if got := revisionRequest(h, "GET", read, ""); got.Code != 200 || got.Body.Len() != len(recording) {
		t.Fatal("could not restore a saved room clip", got.Code)
	}
	if rec := revisionRequest(h, "GET", "files?scope=room-auto-cut&cutRevision=1", ""); rec.Code != 200 || !strings.Contains(rec.Body.String(), "private.mp4") {
		t.Fatal("current room revision cannot read the chosen folder", rec.Code)
	}
	for _, rv := range []string{"", "junk", "1&cutRevision=1", "-1", "18446744073709551616"} {
		if rec := revisionRequest(h, "GET", "files?scope=room-auto-cut&cutRevision="+rv, ""); rec.Code != 409 {
			t.Errorf("invalid or repeated revision %q accepted", rv)
		}
	}
	if err := s.startOffline(offlineTestOrigin, 1); err != nil {
		t.Fatal(err)
	}
	check("1", "offline_watching")
	if _, err := os.Stat(private); err != nil {
		t.Fatal("stale delete affected the private folder", err)
	}
	if _, err := os.Stat(filepath.Join(b, "ApexLocalCut", "room.json")); !os.IsNotExist(err) {
		t.Fatal("unexpected room output in private folder")
	}
	if files, _ := filepath.Glob(filepath.Join(b, "ApexLocalCut", ".apex-write-*")); len(files) != 0 {
		t.Fatal("stale write left a staging file")
	}
}

func TestRoomCutRevisionOldPageCannotFollowNewDirectory(t *testing.T) {
	s, _, b := revisionServer(t)
	h := s.Handler()
	if r := revisionRequest(h, "GET", "files?scope=room-auto-cut", ""); r.Code != 200 {
		t.Fatalf("unmodified legacy folder unavailable: %d", r.Code)
	}
	if _, err := s.setScope(ScopeRoomAutoCut, b); err != nil {
		t.Fatal(err)
	}
	for _, req := range []struct{ method, url string }{
		{"POST", "room-auto-cut/open"}, {"GET", "files?scope=room-auto-cut"}, {"GET", "watch?scope=room-auto-cut"},
	} {
		r := revisionRequest(h, req.method, req.url, "")
		if r.Code != 409 || !strings.Contains(r.Body.String(), "room_folder_changed") {
			t.Errorf("page without a confirmed folder followed a new selection: %s %d", req.url, r.Code)
		}
	}
	if r := revisionRequest(h, "GET", "files?scope=room-auto-cut&cutRevision=1", ""); r.Code != 200 {
		t.Fatalf("confirmed selection denied: %d", r.Code)
	}
}

func TestRoomCutRevisionRejectsReplacementAtTheSamePath(t *testing.T) {
	s, a, _ := revisionServer(t)
	h := s.Handler()
	if err := os.Rename(a, a+"-archived"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(a, 0700); err != nil {
		t.Fatal(err)
	}
	for _, req := range []struct{ method, url string }{
		{"POST", "room-auto-cut/open?cutRevision=0"}, {"GET", "files?scope=room-auto-cut&cutRevision=0"},
		{"GET", "watch?scope=room-auto-cut&cutRevision=0"},
	} {
		r := revisionRequest(h, req.method, req.url, "")
		if r.Code != 409 || !strings.Contains(r.Body.String(), "room_folder_changed") {
			t.Errorf("confirmed path now points to a different directory: %s %d", req.url, r.Code)
		}
	}
	if s.startOffline(offlineTestOrigin, 0) == nil {
		t.Fatal("started private processing on an unconfirmed replacement folder")
	}
	if _, err := os.Stat(filepath.Join(a, RoomAutoCutOutputDirName)); !os.IsNotExist(err) {
		t.Errorf("created an output in the replacement folder: %v", err)
	}
}

func TestRoomCutRevisionFailedSelectionKeepsOriginal(t *testing.T) {
	s, a, b := revisionServer(t)
	if err := os.Mkdir(s.scopes.configPath+".tmp", 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := s.setScope(ScopeRoomAutoCut, b); err == nil {
		t.Fatal("unexpected settings write success")
	}
	if root, err := s.scopes.Get(ScopeRoomAutoCut); err != nil || root != a {
		t.Fatal("a failed folder change redirected the old revision")
	}
}

func TestRoomCutRevisionWriteStaysInSelectedFolder(t *testing.T) {
	s, a, b := revisionServer(t)
	h := s.Handler()
	const rel = "ApexLocalCut/session.json"
	rec := revisionRequest(h, "POST", "writes?cutRevision=0", `{"scope":"room-auto-cut","relPath":"ApexLocalCut/session.json"}`)
	var session struct{ ID string }
	if rec.Code != 201 || json.Unmarshal(rec.Body.Bytes(), &session) != nil || session.ID == "" {
		t.Fatal("initial write refused", rec.Code)
	}
	if _, err := s.setScope(ScopeRoomAutoCut, b); err != nil {
		t.Fatal(err)
	}
	if rec = revisionRequest(h, "PUT", "writes/"+session.ID+"?offset=0", "{}"); rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	if rec = revisionRequest(h, "POST", "writes/"+session.ID+"/commit", ""); rec.Code != 200 {
		t.Fatal(rec.Code)
	}
	if raw, err := os.ReadFile(filepath.Join(a, rel)); err != nil || string(raw) != "{}" {
		t.Fatal("original folder did not receive its own write", err)
	}
	if _, err := os.Stat(filepath.Join(b, rel)); !os.IsNotExist(err) {
		t.Fatal("write followed a newer selection")
	}
}

type revisionDelayedBody struct {
	*strings.Reader
	waiting chan struct{}
	resume  chan struct{}
}

func (b *revisionDelayedBody) Read(dst []byte) (int, error) {
	if b.waiting != nil {
		close(b.waiting)
		b.waiting = nil
		<-b.resume
	}
	return b.Reader.Read(dst)
}

func TestRoomCutRevisionChangesWhileWaitingForPickerOrWriteBody(t *testing.T) {
	for _, op := range []string{"pick-dir", "writes?cutRevision=0"} {
		t.Run(op, func(t *testing.T) {
			s, a, b := revisionServer(t)
			waiting, resume := make(chan struct{}), make(chan struct{})
			body := &revisionDelayedBody{Reader: strings.NewReader(`{"scope":"room-auto-cut","relPath":"ApexLocalCut/new.json"}`)}
			if op == "pick-dir" {
				s.pickDir = func(context.Context, string) (string, error) {
					close(waiting)
					<-resume
					return a, nil
				}
			} else {
				body.waiting, body.resume = waiting, resume
			}
			req := httptest.NewRequest("POST", "http://127.0.0.1:18794/local-api/"+op, body)
			req.Header.Set("X-Helper-Token", "tok-143")
			h := s.Handler()
			rec := httptest.NewRecorder()
			done := make(chan struct{})
			go func() { h.ServeHTTP(rec, req); close(done) }()
			select {
			case <-waiting:
			case <-done:
				t.Fatal("operation did not reach its waiting point", rec.Code)
			case <-time.After(5 * time.Second):
				close(resume)
				t.Fatal("no picker or body read")
			}
			choice := make(chan error, 1)
			go func() { _, err := s.setScope(ScopeRoomAutoCut, b); choice <- err }()
			select {
			case err := <-choice:
				close(resume)
				<-done
				if err != nil {
					t.Fatal("pending request prevented a directory change", err)
				}
			case <-time.After(5 * time.Second):
				close(resume)
				<-done
				t.Fatal("directory lock held across picker or request body")
			}
			if op == "pick-dir" {
				assertRoomRevision(t, rec, 2)
				if root, err := s.scopes.Get(ScopeRoomAutoCut); err != nil || root != a {
					t.Fatal("picker response used another selection")
				}
			} else if rec.Code != 409 || !strings.Contains(rec.Body.String(), "room_folder_changed") {
				t.Fatal("write was authorized against the directory selected before decoding the body", rec.Code)
			}
		})
	}
}
