package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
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
