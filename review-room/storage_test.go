package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStorageAdmissionEvictsOldestIdleBackingFileAcrossRooms(t *testing.T) {
	f := setupWithStorage(t, "", 100, time.Hour)
	first := f.create(t, "")
	firstWS := f.connect(t, first)
	readState(t, firstWS, first.Member, 1, 1)
	clip1 := addClip(t, f, first, 50, "first.mp4")
	// Mark first member ready so clip1 is idle (not actively being downloaded)
	sendClipCommand(t, firstWS, map[string]any{"type": "media_progress", "clipId": clip1.ID, "progress": 1})

	second := f.create(t, "")
	secondWS := f.connect(t, second)
	readState(t, secondWS, second.Member, 1, 1)
	addClip(t, f, second, 40, "second.mp4")

	// Reject >2GB single clip
	post := func(size int64, status int) []byte {
		body, _ := json.Marshal(map[string]any{"name": "new.mp4", "size": size, "duration": 5, "width": 640, "height": 480})
		return clipRequest(t, f, http.MethodPost, "/api/rooms/"+second.Room+"/clips", second.Token, body, status)
	}
	post(2_000_000_001, http.StatusRequestEntityTooLarge)

	// Uploading 45 bytes pushes 90+45 > 100 -> must FIFO-evict clip1's backing file while preserving clip1 in first's playlist!
	post(45, http.StatusCreated)
	readClips(t, firstWS, func(state receivedClips) bool {
		return len(state.Clips) == 1 && state.Clips[0].ID == clip1.ID && state.Clips[0].CloudPurged
	})
}

func TestRoomQuotaAndPerSourceOverrideStillRespectExplicitEnvCaps(t *testing.T) {
	t.Setenv("REVIEW_ROOM_PER_ROOM_LIMIT_BYTES", "10")
	f := setupWithStorage(t, "", 30, time.Hour)
	first := f.create(t, "")
	ws := f.connect(t, first)
	readState(t, ws, first.Member, 1, 1)
	guest := f.join(t, first, "guest")
	other := f.connect(t, guest)
	readState(t, other, first.Member, 2, 2)
	// Active clip with guest progress < 1 is protected from eviction -> 507 when room cap exceeded!
	clip := addClip(t, f, first, 8, "first.mp4")
	body, _ := json.Marshal(map[string]any{"name": "extra.mp4", "size": 3, "duration": 3, "width": 640, "height": 480})
	res := clipRequest(t, f, "POST", "/api/rooms/"+first.Room+"/clips", guest.Token, body, 507)
	if !strings.Contains(string(res), "本房间") {
		t.Fatalf("quota message should identify the room: %s", res)
	}
	second := f.create(t, "")
	secondWS := f.connect(t, second)
	readState(t, secondWS, second.Member, 1, 1)
	addClip(t, f, second, 10, "second.mp4")

	sendClipCommand(t, ws, map[string]any{"type": "delete_clip", "clipId": clip.ID})
	readClips(t, other, func(s receivedClips) bool { return s.Clips != nil && len(s.Clips) == 0 })
	addClip(t, f, guest, 10, "new.mp4")
}

func TestStoragePerSourceAcrossRooms(t *testing.T) {
	t.Setenv("REVIEW_ROOM_PER_ROOM_LIMIT_BYTES", "10")
	t.Setenv("REVIEW_ROOM_PER_SOURCE_LIMIT_BYTES", "20")
	f := setupWithStorage(t, "", 30, time.Hour)
	var hosts []admission
	for i := 0; i < 3; i++ {
		host := f.create(t, "")
		hosts = append(hosts, host)
		ws := f.connect(t, host)
		readState(t, ws, host.Member, 1, 1)
		if i < 2 {
			// Active clip with host progress < 1 stays protected -> explicit source cap blocks 3rd room
			addClip(t, f, host, 10, "pending.mp4")
		}
	}
	host := hosts[2]
	body, _ := json.Marshal(map[string]any{"name": "extra.mp4", "size": 1, "width": 640, "height": 480, "duration": 3})
	clipRequest(t, f, "POST", "/api/rooms/"+host.Room+"/clips", host.Token, body, 507)
	f.post(t, "/api/rooms/"+hosts[0].Room+"/leave", hosts[0].Token, nil, 204)
	addClip(t, f, host, 10, "released.mp4")
}

func TestStorageReservationReleasedOnceAfterFinalClose(t *testing.T) {
	s := &server{limits: storageLimits{global: 30, room: 30, source: 30}}
	r := &room{}
	c := &clip{room: r, publicClip: publicClip{clipMetadata: clipMetadata{Size: 10}}}
	c.file = &clipFile{size: c.Size, source: c.source, room: c.room, owner: c}
	s.reserveFileStorageLocked(c.file)
	c.file.openFiles = 2
	s.markFileUnlinkedLocked(c.file)
	s.closeBackingFileLocked(c.file)
	if s.storageBytes != 10 || r.storageBytes != 10 || s.sourceBytes[c.source] != 10 {
		t.Fatal("unlink released quota while a reader was still active")
	}
	s.closeBackingFileLocked(c.file)
	s.markFileUnlinkedLocked(c.file)
	if s.storageBytes != 0 || r.storageBytes != 0 || len(s.sourceBytes) != 0 {
		t.Fatal("room expiry and clip deletion must release all counters exactly once")
	}
}

func TestDefaultStorageBudgets(t *testing.T) {
	t.Setenv("REVIEW_ROOM_PER_ROOM_LIMIT_BYTES", "")
	t.Setenv("REVIEW_ROOM_PER_SOURCE_LIMIT_BYTES", "")
	limits, err := newStorageLimits(defaultStorageLimit)
	if err != nil || limits != (storageLimits{global: 30_000_000_000, room: 30_000_000_000, source: 30_000_000_000}) {
		t.Fatalf("wrong default budgets %+v, %v", limits, err)
	}
	for _, key := range []string{"REVIEW_ROOM_PER_ROOM_LIMIT_BYTES", "REVIEW_ROOM_PER_SOURCE_LIMIT_BYTES"} {
		t.Setenv(key, "0")
		if _, err := newStorageLimits(defaultStorageLimit); err == nil || !strings.Contains(err.Error(), key) {
			t.Fatalf("invalid %s was accepted or misreported: %v", key, err)
		}
		t.Setenv(key, "")
	}
}

func TestRoomClipCountBoundsTinyReservations(t *testing.T) {
	s := &server{limits: storageLimits{global: 999, room: 999, source: 999}}
	r := &room{clips: make([]*clip, maxRoomClips)}
	if reason := s.storageRefusalLocked(r, netip.Addr{}, 1, true); !strings.Contains(reason, "本房间") {
		t.Fatalf("missing count limit: %q", reason)
	}
}

func TestLeaveAcknowledgesRetirementBeforeSlowMediaCleanup(t *testing.T) {
	r := &room{id: "with-media"}
	host := r.admit("Host", time.Now())
	s := &server{rooms: map[string]*room{r.id: r}, root: t.TempDir(), now: time.Now}
	c := &clip{room: r, publicClip: publicClip{clipMetadata: clipMetadata{Size: 5}}}
	r.clips = append(r.clips, c)
	c.file = &clipFile{size: c.Size, source: c.source, room: c.room, owner: c}
	s.reserveFileStorageLocked(c.file)
	ts := httptest.NewServer(s.handler())
	defer ts.Close()

	// Simulate another slow cleanup holding the shared filesystem queue.
	// Use an actual HTTP client so an unflushed WriteHeader cannot pass.
	s.cleanupMu.Lock()
	defer s.cleanupMu.Unlock()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/api/rooms/"+r.id+"/leave", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+host.token)
	res, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("leave blocked on storage cleanup: %v", err)
	}
	defer res.Body.Close()
	s.mu.Lock()
	defer s.mu.Unlock()
	if res.StatusCode != http.StatusNoContent || s.rooms[r.id] != nil ||
		len(s.retiredStorage) != 1 || s.storageBytes != c.Size {
		t.Fatal("leave must retire the room without releasing pending storage")
	}
}

func TestStorageEvictsStaleZeroChunkActiveClipPastGrace(t *testing.T) {
	f := setupWithStorage(t, "", 100, time.Hour)
	first := f.create(t, "")
	firstWS := f.connect(t, first)
	readState(t, firstWS, first.Member, 1, 1)
	// Reserve 100% of storage with zero uploaded chunks; clip becomes activeClip while host stays idle (progress 0).
	clip1 := addClip(t, f, first, 100, "pin.mp4")

	second := f.create(t, "")
	secondWS := f.connect(t, second)
	readState(t, secondWS, second.Member, 1, 1)

	body, _ := json.Marshal(map[string]any{"name": "legit.mp4", "size": 100, "duration": 5, "width": 640, "height": 480})
	// Within start grace (59s), the empty reservation is still protected.
	f.clock.Add(int64(59 * time.Second))
	clipRequest(t, f, http.MethodPost, "/api/rooms/"+second.Room+"/clips", second.Token, body, http.StatusInsufficientStorage)

	// Past start grace (61s total), the zero-chunk activeClip is evicted so another room can upload.
	f.clock.Add(int64(2 * time.Second))
	clipRequest(t, f, http.MethodPost, "/api/rooms/"+second.Room+"/clips", second.Token, body, http.StatusCreated)
	readArrangement(t, firstWS, func(state snapshot) bool {
		return len(state.Clips) == 1 && state.Clips[0].ID == clip1.ID && state.Clips[0].CloudPurged && state.Clips[0].PurgeReason == "evicted"
	})
}

func TestStorageEvictsStaleZeroChunkPausedHandoffPastGrace(t *testing.T) {
	size := relayRecordingSize(t, "B.mp4")
	f := setupWithStorage(t, "", size, time.Hour)
	first := f.create(t, "")
	firstWS := f.connect(t, first)
	readState(t, firstWS, first.Member, 1, 1)

	pinned := registerAssistedClip(t, f, first, "B.mp4", true)
	grant := pinned.issue(t, f, first, "pin", 200)
	pinned.checkHandoff(t, f, grant, "/claim", pinned.claimBody(true), "paused", false, false)

	second := f.create(t, "")
	secondWS := f.connect(t, second)
	readState(t, secondWS, second.Member, 1, 1)

	body, _ := json.Marshal(map[string]any{"name": "legit.mp4", "size": size, "duration": 5, "width": 640, "height": 480})
	// Within start grace, the paused handoff reservation stays protected.
	f.clock.Add(int64(59 * time.Second))
	clipRequest(t, f, http.MethodPost, "/api/rooms/"+second.Room+"/clips", second.Token, body, http.StatusInsufficientStorage)

	// Past start grace, the zero-chunk paused handoff clip is evicted instead of pinning the global pool.
	f.clock.Add(int64(2 * time.Second))
	clipRequest(t, f, http.MethodPost, "/api/rooms/"+second.Room+"/clips", second.Token, body, http.StatusCreated)
	readArrangement(t, firstWS, func(state snapshot) bool {
		return len(state.Clips) == 1 && state.Clips[0].ID == pinned.ID && state.Clips[0].CloudPurged && state.Clips[0].PurgeReason == "evicted"
	})
	clipRequest(t, f, http.MethodGet, pinned.base+"/handoff", grant.Ticket, nil, http.StatusUnauthorized)
}

func waitDetached(t *testing.T, f *fixture, member admission) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.url+"/api/rooms/"+member.Room+"/remember", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+member.Token)
		req.Header.Set("X-Room-Recover", "1")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode == http.StatusConflict || resp.StatusCode == http.StatusForbidden {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("timed out waiting for peer disconnect")
}

func TestEmptyRoomWithStaleZeroChunkPausedHandoffExpires(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)

	pinned := registerAssistedClip(t, f, host, "B.mp4", true)
	grant := pinned.issue(t, f, host, "pin-empty", 200)
	pinned.checkHandoff(t, f, grant, "/claim", pinned.claimBody(true), "paused", false, false)
	ws.CloseNow()
	waitDetached(t, f, host)

	// Past reconnectGrace (30s) but still within emptyReservationGrace (60s): room stays alive.
	f.clock.Add(int64(59 * time.Second))
	pinned.checkHandoff(t, f, grant, "", nil, "paused", false, false)

	// Past emptyReservationGrace (61s total): empty room with only zero-chunk paused handoff is destroyed.
	f.clock.Add(int64(2 * time.Second))
	clipRequest(t, f, http.MethodGet, pinned.base+"/handoff", grant.Ticket, nil, http.StatusNotFound)
}

func TestPausedHandoffWithUploadedChunkSurvivesGraceAndStoragePressure(t *testing.T) {
	info, err := os.Stat(filepath.Join("..", "site", "demo-apex-clip.mp4"))
	if err != nil {
		t.Fatal(err)
	}
	f := setupWithStorage(t, "", info.Size(), 10*time.Millisecond)
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)

	partial := registerAssistedClip(t, f, host, "demo-apex-clip.mp4", false)
	grant := partial.issue(t, f, host, "partial", 200)
	partial.checkHandoff(t, f, grant, "/claim", partial.claimBody(false), "active", true, false, false)
	clipRequest(t, f, http.MethodPut, partial.base+"/handoff/chunks/0", grant.Ticket, partial.media[:chunkBytes], 204)
	partial.checkHandoff(t, f, grant, "/pause", []byte(`{"paused":true}`), "paused", false, true, false)
	ws.CloseNow()
	waitDetached(t, f, host)

	// Past emptyReservationGrace (60s), a paused handoff with >=1 uploaded chunk keeps the room alive
	// and stays protected under storage pressure.
	f.clock.Add(int64(90 * time.Second))
	partial.checkHandoff(t, f, grant, "", nil, "paused", false, true, false)

	other := f.create(t, "")
	otherWS := f.connect(t, other)
	readState(t, otherWS, other.Member, 1, 1)
	body, _ := json.Marshal(map[string]any{"name": "blocked.mp4", "size": 1024, "duration": 5, "width": 640, "height": 480})
	clipRequest(t, f, http.MethodPost, "/api/rooms/"+other.Room+"/clips", other.Token, body, http.StatusInsufficientStorage)
}
