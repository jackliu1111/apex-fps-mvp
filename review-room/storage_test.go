package main

import (
	"encoding/json"
	"net/http"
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
	post(2*1024*1024*1024+1, http.StatusRequestEntityTooLarge)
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
