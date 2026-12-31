package main

import (
	"bytes"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func lifecycleRoom(t *testing.T) (*server, *room, *member, *member, *clip) {
	s := newWorkspaceTestServer(t, "")
	now := time.Unix(100, 0)
	s.now = func() time.Time { return now }
	r := &room{id: "probe", active: now, activeClip: "c"}
	s.rooms[r.id] = r
	os.Mkdir(filepath.Join(s.root, r.id), 0700)
	a, b := r.admit("A", now), r.admit("B", now)
	for _, m := range r.members {
		m.peer = &peer{updates: make(chan any, 40)}
	}
	c := &clip{room: r, publicClip: publicClip{ID: "c", Uploader: a.ID, clipMetadata: clipMetadata{Size: 10}, ChunkSize: 10, Ready: []bool{true}, RelayNeeded: []bool{false}, Progress: map[string]float64{a.ID: 1, b.ID: 1}, Routes: map[string]string{}}, writing: []bool{false}, fingerprint: strings.Repeat("a", 64), requests: map[string][]bool{}, deferred: map[string]bool{}}
	r.clips = []*clip{c}
	if err := s.allocateClipFileLocked(c, netip.Addr{}); err != nil {
		t.Fatal(err)
	}
	return s, r, a, b, c
}
func lifecycleRequest(s *server, r *room, m *member, c *clip, route string) int {
	req := httptest.NewRequest("POST", "/api/rooms/"+r.id+"/clips/c/"+route, strings.NewReader(`{"fingerprint":"`+c.fingerprint+`"}`))
	req.Header.Set("Authorization", "Bearer "+m.token)
	req.SetPathValue("id", r.id)
	req.SetPathValue("clip", c.ID)
	w := httptest.NewRecorder()
	if route == "source" {
		s.validateUploadSource(w, req)
	} else {
		s.restoreClipSource(w, req)
	}
	return w.Code
}
func TestLifecycleEarlyPurge(t *testing.T) {
	s, r, _, b, c := lifecycleRoom(t)
	start := s.now()
	s.refreshAutoPurgeLocked(r, c, start)
	s.now = func() time.Time { return start.Add(4 * time.Second) }
	r.resetTransfers(b)
	s.applyClipCommand(r, b, roomCommand{Type: "media_progress", ClipID: c.ID, Progress: 1})
	s.now = func() time.Time { return start.Add(5 * time.Second) }
	s.sweep()
	if c.CloudPurged {
		t.Error("purged 1 s after re-ready, expected 5 s")
	}
}
func TestLifecycleClose(t *testing.T) {
	s, r, _, _, c := lifecycleRoom(t)
	start := s.now()
	c.file.openFiles++
	s.refreshAutoPurgeLocked(r, c, start)
	s.closeBackingFileLocked(c.file)
	s.now = func() time.Time { return start.Add(30 * time.Second) }
	s.sweep()
	if !c.CloudPurged {
		t.Error("B4 file still present after 30 s")
	}
}
func TestLifecycleRemoveFailure(t *testing.T) {
	s, r, _, b, c := lifecycleRoom(t)
	p := c.file.path
	os.Remove(p)
	os.Mkdir(p, 0700)
	os.WriteFile(filepath.Join(p, "block"), []byte{0}, 0600)
	c.purgeAt = s.now()
	s.runDueAutoPurges()
	if c.CloudPurged && c.file != nil {
		t.Errorf("marked purged with live file, bytes=%d, ready=%v", s.storageBytes, c.Ready)
	}
	os.RemoveAll(p)
	os.WriteFile(p, make([]byte, 10), 0600)
	s.sweep()
	if c.file != nil || s.storageBytes != 0 || r.storageBytes != 0 || len(s.sourceBytes) > 0 {
		t.Errorf("no retry, restore=%d gen=%d", lifecycleRequest(s, r, b, c, "restore"), c.CloudGen)
	}
}
func TestLifecycleConflict(t *testing.T) {
	s, r, _, b, c := lifecycleRoom(t)
	c.Ready = []bool{true, false}
	c.writing = []bool{false, false}
	c.ChunkSize = 5
	c.HasSource = true
	status := lifecycleRequest(s, r, b, c, "restore")
	if status != 409 || !c.Ready[0] {
		t.Errorf("B9 restore=%d ready=%v gen=%d", status, c.Ready, c.CloudGen)
	}
}
func TestLifecycleB3(t *testing.T) {
	s, r, a, b, c := lifecycleRoom(t)
	s.purgeClipFile(c, c.file, "all_downloaded")
	s.limits = storageLimits{global: 100, room: 100, source: 100}
	other := &clip{room: r, publicClip: publicClip{ID: "other", Uploader: a.ID, clipMetadata: clipMetadata{Size: 81}, ChunkSize: 81, Ready: []bool{true}, Progress: map[string]float64{}}}
	r.clips = append(r.clips, other)
	if err := s.allocateClipFileLocked(other, netip.Addr{}); err != nil {
		t.Fatal(err)
	}
	s.cleanupMu.Lock()
	var wg sync.WaitGroup
	results := make(chan int, 2)
	for _, m := range []*member{a, b} {
		wg.Add(1)
		go func() { defer wg.Done(); results <- lifecycleRequest(s, r, m, c, "restore") }()
	}
	buf := make([]byte, 1<<18)
	reached := false
	for limit := time.Now().Add(3 * time.Second); time.Now().Before(limit); {
		n := runtime.Stack(buf, true)
		if bytes.Count(buf[:n], []byte(").cleanupStorage(")) >= 2 {
			reached = true
			break
		}
		runtime.Gosched()
	}
	s.cleanupMu.Unlock()
	wg.Wait()
	first, second := <-results, <-results
	if !reached || min(first, second) != 200 || max(first, second) != 409 || c.CloudGen != 2 || c.file == nil || c.file.openFiles != 0 || s.storageBytes != 10 || r.storageBytes != 10 {
		t.Fatalf("allocation barrier=%v status=%d,%d gen=%d used=%d", reached, first, second, c.CloudGen, s.storageBytes)
	}
	if entries, err := os.ReadDir(filepath.Join(s.root, r.id)); err != nil || len(entries) != 1 {
		t.Fatal("unexpected physical file count", len(entries), err)
	}
	s.mu.Lock()
	s.destroyLocked(r)
	s.mu.Unlock()
	s.cleanupStorage()
	if _, err := os.Stat(filepath.Join(s.root, r.id)); !os.IsNotExist(err) {
		t.Fatal("retired directory remains")
	}
	if s.storageBytes != 0 || r.storageBytes != 0 || len(s.sourceBytes) != 0 {
		t.Errorf("B3 after room removed storage=%d gen=%d", s.storageBytes, c.CloudGen)
	}
}
func TestLifecycleRace(t *testing.T) {
	s, r, _, b, c := lifecycleRoom(t)
	s.purgeClipFile(c, c.file, "evicted")
	var wg sync.WaitGroup
	for _, route := range []string{"restore", "source"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 200; i++ {
				if status := lifecycleRequest(s, r, b, c, route); status != 200 && status != 204 {
					t.Errorf("failed %s: %d", route, status)
					return
				}
				if route == "restore" {
					// Alternate between a purged cache and an active restorer. B is
					// authorized for source validation in both states.
					if !s.purgeClipFile(c, c.file, "evicted") {
						t.Error("purge failed")
						return
					}
				}
			}
		}()
	}
	wg.Wait()
}
func TestLifecycleB7(t *testing.T) {
	s, r, _, _, c := lifecycleRoom(t)
	ing := r.admitIngest("workspace", s.now())
	ing.peer = &peer{updates: make(chan any, 40)}
	c.ingestOwner = ing.ID
	s.deleteClips(r, ing, ing.peer, roomCommand{Type: "delete_clip", ClipID: c.ID})
	if len(r.clips) != 1 {
		t.Fatal("missing before purge")
	}
	s.purgeClipFile(c, c.file, "all_downloaded")
	s.deleteClips(r, ing, ing.peer, roomCommand{Type: "delete_clip", ClipID: c.ID})
	if len(r.clips) != 1 {
		t.Error("B7 playlist lost after purge + cancel")
	}
}
func TestLifecycleB2Restore(t *testing.T) {
	s, r, a, b, c := lifecycleRoom(t)
	s.purgeClipFile(c, c.file, "all_downloaded")
	c.Progress[a.ID] = 0
	if lifecycleRequest(s, r, b, c, "restore") != 200 {
		t.Fatal("restore failed")
	}
	req := httptest.NewRequest("PUT", "/api/rooms/probe/clips/c/chunks/0", strings.NewReader("0123456789"))
	req.Header.Set("Authorization", "Bearer "+b.token)
	w := httptest.NewRecorder()
	s.handler().ServeHTTP(w, req)
	if w.Code != 204 {
		t.Fatal(w.Code)
	}
	req = httptest.NewRequest("GET", "/api/rooms/probe/clips/c/chunks/0", nil)
	req.Header.Set("Authorization", "Bearer "+a.token)
	w = httptest.NewRecorder()
	s.handler().ServeHTTP(w, req)
	if w.Code != 200 {
		t.Errorf("B2 after B restored, A download=%d hasSource=%v focus=%q", w.Code, c.HasSource, r.downloadFocus.id)
	}
}

func TestIngestOperationReorderAndQuota(t *testing.T) {
	s, r, _, _, _ := lifecycleRoom(t)
	ing := r.admitIngest("sender", s.now())
	ing.peer = &peer{updates: make(chan any, 30)}
	before := s.storageBytes
	post := func(route, id string, want int) string {
		req := httptest.NewRequest("POST", "/api/rooms/probe/"+route, strings.NewReader(`{"operationId":"`+id+`","name":"x.mp4","size":4,"width":2,"height":2,"duration":1}`))
		req.Header.Set("Authorization", "Bearer "+ing.token)
		w := httptest.NewRecorder()
		s.handler().ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s: got %d want %d", route, w.Code, want)
		}
		return w.Body.String()
	}
	post("cancel-upload", "early", 200)
	post("clips", "early", 404)
	post("clips", "late", 201)
	id := r.clips[1].ID
	path := r.clips[1].file.path
	if !strings.Contains(post("clips", "late", 200), id) || s.storageBytes != before+4 || len(r.clips) != 2 {
		t.Fatal("duplicate reservation")
	}
	post("cancel-upload", "late", 200)
	post("cancel-upload", "late", 200)
	post("clips", "late", 404)
	if _, err := os.Stat(path); !os.IsNotExist(err) || len(r.clips) != 1 || s.storageBytes != before || r.storageBytes != before || r.uploadFocus.id == id {
		t.Fatal("orphan after cancellation")
	}
}

func TestRestoreExcludesOldSenderAndCanResume(t *testing.T) {
	s, r, a, b, c := lifecycleRoom(t)
	s.purgeClipFile(c, c.file, "evicted")
	c.Ready = []bool{false, false}
	c.RelayNeeded = []bool{false, false}
	c.writing = []bool{false, false}
	c.ChunkSize = 5
	if lifecycleRequest(s, r, b, c, "restore") != 200 {
		t.Fatal("restore failed")
	}
	c.Ready[0] = true
	gen := c.CloudGen
	if lifecycleRequest(s, r, a, c, "restore") != 409 || c.isSourceOwner(a) {
		t.Fatal("concurrent sender admitted")
	}
	r.resetTransfers(b)
	if lifecycleRequest(s, r, a, c, "restore") != 200 || !c.Ready[0] || c.CloudGen != gen || s.storageBytes != 10 {
		t.Fatal("resume lost first chunk")
	}
	c.file.deleting = true
	if lifecycleRequest(s, r, b, c, "restore") != 409 {
		t.Fatal("deleting generation reused")
	}
}

func TestIngestExpiryWithViewerAndUnclaimedRoom(t *testing.T) {
	s, r, _, _, _ := lifecycleRoom(t)
	now := s.now()
	ing := r.admitIngest("sender", now)
	s.expireLocked(r, now.Add(29*time.Second))
	if r.session(ing.token) != ing {
		t.Fatal("grace shortened")
	}
	s.expireLocked(r, now.Add(31*time.Second))
	if r.session(ing.token) != nil || s.rooms[r.id] != r {
		t.Fatal("session expiry destroyed active room")
	}
	r.members = nil
	r.handoff = &hostHandoff{expiresAt: now.Add(5 * time.Minute)}
	if s.expireLocked(r, now.Add(299*time.Second)) || !s.expireLocked(r, now.Add(300*time.Second)) {
		t.Fatal("handoff expiry boundary")
	}
	s.cleanupStorage()
}

func TestBackgroundUploadKeepsUnclaimedRoomAlive(t *testing.T) {
	f := setup(t, "")
	ingest := f.post(t, "/api/rooms/workspace", "", map[string]string{"name": "Sender"}, 201)
	ws := f.connect(t, ingest)
	readState(t, ws, "", 0, 0)
	c := addClip(t, f, ingest, 1, "background.mp4")
	f.clock.Add(int64(4 * time.Hour))
	path := "/api/rooms/" + ingest.Room + "/clips/" + c.ID + "/chunks/0"
	clipRequest(t, f, "PUT", path, ingest.Token, []byte{1}, 204)
	// Eight hours since creation, but only four since the upload completed.
	f.clock.Add(int64(4 * time.Hour))
	f.join(t, ingest, "Viewer")
}

func TestDirectTransferExtendsIdleDeadlineOnlyOnProgress(t *testing.T) {
	s, r, _, receiver, c := lifecycleRoom(t)
	c.PreferDirect = true
	c.Progress[receiver.ID] = 0
	start := s.now()
	now := start.Add(idleTimeout - time.Minute)
	s.now = func() time.Time { return now }
	cmd := roomCommand{Type: "media_progress", ClipID: c.ID, Route: "direct", Progress: 0.5}
	s.command(r, receiver, receiver.peer, cmd)
	lastProgress := now
	now = start.Add(idleTimeout)
	if s.expireLocked(r, now) {
		t.Fatal("direct transfer did not keep the room alive")
	}
	cmd.AutoPaused = true
	s.command(r, receiver, receiver.peer, cmd)
	if !r.active.Equal(lastProgress) {
		t.Fatal("a status change without new bytes extended the idle deadline")
	}
}

func TestIngestReconnectAndExplicitReauthentication(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	viewer := f.connect(t, host)
	readState(t, viewer, host.Member, 1, 1)
	path := "/api/rooms/" + host.Room
	join := func() admission {
		return f.post(t, path+"/ingest", "", map[string]string{"name": "Sender", "pass": host.Pass}, 201)
	}
	a := join()
	first := f.connect(t, a)
	readState(t, first, host.Member, 1, 1)
	clip := addClip(t, f, a, chunkBytes+1, "resume.mp4")
	last := path + "/clips/" + clip.ID + "/chunks/1"
	clipRequest(t, f, "PUT", last, a.Token, []byte{1}, 204)
	first.CloseNow()
	waitInterrupted := func() {
		readClips(t, viewer, func(s receivedClips) bool { return len(s.Clips) == 1 && s.Clips[0].Interrupted && s.Clips[0].Ready[1] })
	}
	waitInterrupted()
	f.clock.Add(int64(29 * time.Second))
	second := f.connect(t, a, clip.ID)
	resumed := readState(t, second, host.Member, 1, 1)
	if resumed.UploadFocus != clip.ID || !resumed.Clips[0].Ready[1] {
		t.Fatal("lost bitmap or grant during grace")
	}
	replacement := f.connect(t, a, clip.ID)
	readState(t, replacement, host.Member, 1, 1)
	closed(t, second, socketReplaced)
	replacement.CloseNow()
	waitInterrupted()
	f.clock.Add(int64(31 * time.Second))
	closed(t, f.connect(t, a), sessionEnded)
	b := join()
	fresh := f.connect(t, b)
	readState(t, fresh, host.Member, 1, 1)
	clipRequest(t, f, "PUT", last, b.Token, []byte{1}, 403)
	f.clock.Add(int64(idleTimeout))
	closed(t, fresh, roomExpired)
	closed(t, f.connect(t, b), roomExpired)
}
