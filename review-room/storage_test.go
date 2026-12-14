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

func TestStorageAdmissionReclaimsExpiredRoomsAndPreservesActiveClips(t *testing.T) {
	f := setupWithStorage(t, "", 10, time.Hour)
	first := f.create(t, "")
	firstWS := f.connect(t, first)
	readState(t, firstWS, first.Member, 1, 1)
	addClip(t, f, first, 8, "first.mp4")

	f.clock.Store(int64(30 * time.Minute))
	second := f.create(t, "")
	secondWS := f.connect(t, second)
	readState(t, secondWS, second.Member, 1, 1)
	current := addClip(t, f, second, 2, "current.mp4")

	post := func(size int64, status int) []byte {
		body, _ := json.Marshal(map[string]any{"name": "new.mp4", "size": size, "duration": 5, "width": 640, "height": 480})
		return clipRequest(t, f, http.MethodPost, "/api/rooms/"+second.Room+"/clips", second.Token, body, status)
	}
	post(2_000_000_001, http.StatusRequestEntityTooLarge)
	if got := string(post(8, http.StatusInsufficientStorage)); !strings.Contains(got, "删除") {
		t.Fatalf("quota refusal should explain how members can free room space: %s", got)
	}
	f.clock.Store(int64(time.Hour))
	post(8, http.StatusCreated)
	readClips(t, secondWS, func(state receivedClips) bool {
		return len(state.Clips) == 2 && state.Clips[0].ID == current.ID
	})
	closed(t, firstWS, roomExpired)
}

func TestRoomQuotaIncludesUnstartedReservationsAndAllowsOtherRooms(t *testing.T) {
	t.Setenv("REVIEW_ROOM_PER_ROOM_LIMIT_BYTES", "10")
	f := setupWithStorage(t, "", 30, time.Hour)
	first := f.create(t, "")
	ws := f.connect(t, first)
	readState(t, ws, first.Member, 1, 1)
	guest := f.join(t, first, "guest")
	other := f.connect(t, guest)
	readState(t, other, first.Member, 2, 2)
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
		readState(t, f.connect(t, host), host.Member, 1, 1)
		if i < 2 {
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
	s := &server{limits: storageLimits{global: 30, room: 10, source: 20}}
	r := &room{}
	c := &clip{room: r, publicClip: publicClip{clipMetadata: clipMetadata{Size: 10}}, openFiles: 2}
	s.reserveClipStorageLocked(c)
	s.markUnlinkedLocked(c)
	s.closeClipFileLocked(c)
	if s.storageBytes != 10 || r.storageBytes != 10 || s.sourceBytes[c.source] != 10 {
		t.Fatal("unlink released quota while a reader was still active")
	}
	s.closeClipFileLocked(c)
	s.markUnlinkedLocked(c)
	if s.storageBytes != 0 || r.storageBytes != 0 || len(s.sourceBytes) != 0 {
		t.Fatal("room expiry and clip deletion must release all counters exactly once")
	}
}

func TestDefaultStorageBudgets(t *testing.T) {
	t.Setenv("REVIEW_ROOM_PER_ROOM_LIMIT_BYTES", "")
	t.Setenv("REVIEW_ROOM_PER_SOURCE_LIMIT_BYTES", "")
	limits, err := newStorageLimits(defaultStorageLimit)
	if err != nil || limits != (storageLimits{global: 30_000_000_000, room: 10_000_000_000, source: 20_000_000_000}) {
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
	if reason := s.storageRefusalLocked(r, netip.Addr{}, 1); !strings.Contains(reason, "本房间") {
		t.Fatalf("missing count limit: %q", reason)
	}
}

func TestLeaveAcknowledgesRetirementBeforeSlowMediaCleanup(t *testing.T) {
	r := &room{id: "with-media"}
	host := r.admit("Host", time.Now())
	s := &server{rooms: map[string]*room{r.id: r}, root: t.TempDir(), now: time.Now}
	c := &clip{room: r, publicClip: publicClip{clipMetadata: clipMetadata{Size: 5}}}
	r.clips = append(r.clips, c)
	s.reserveClipStorageLocked(c)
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
