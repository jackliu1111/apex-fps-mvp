package main

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestSlowPeerKeepsLatestProgressWithoutCopyingBrushOrBitmap(t *testing.T) {
	p := &peer{mediaDeltas: true, updates: make(chan any, 32), ended: make(chan websocket.StatusCode, 1)}
	m := &member{publicMember: publicMember{ID: "guest"}, peer: p, token: "guest-token"}
	c := &clip{publicClip: publicClip{ID: "clip", Uploader: "guest", Ready: make([]bool, 400), Progress: map[string]float64{}}}
	r := &room{id: "r", activeClip: c.ID, members: []*member{m}, clips: []*clip{c},
		playback: playbackState{State: playbackPaused, ClipID: c.ID},
		strokes:  []brushStroke{{ID: "stroke", Points: make([]brushPoint, 1024)}}}
	s := &server{rooms: map[string]*room{r.id: r}, now: time.Now}
	for i := 1; i <= 100; i++ {
		s.command(r, m, p, roomCommand{Type: "media_progress", ClipID: c.ID, Progress: float64(i) / 100})
	}
	if len(p.ended) != 0 || len(p.updates) != 1 {
		t.Fatalf("100 progress updates produced %d queued frames, disconnect=%t", len(p.updates), len(p.ended) != 0)
	}
	data, err := json.Marshal(<-p.updates)
	var delta struct {
		Type     string
		Progress map[string]map[string]float64
	}
	if err != nil || len(data) > 256 || json.Unmarshal(data, &delta) != nil || delta.Type != "media_progress" || delta.Progress[c.ID][m.ID] != 1 {
		t.Fatalf("expected one compact, up-to-date progress frame, got %d bytes: %v", len(data), err)
	}
}

func TestProgressPreservesOtherClipsAndSnapshotOrder(t *testing.T) {
	p := &peer{mediaDeltas: true, updates: make(chan any, 4)}
	m := &member{publicMember: publicMember{ID: "viewer"}, peer: p}
	a := &clip{publicClip: publicClip{ID: "a", Progress: map[string]float64{m.ID: 0.1}}}
	b := &clip{publicClip: publicClip{ID: "b", Progress: map[string]float64{m.ID: 0.2}}}
	r := &room{members: []*member{m}, clips: []*clip{a, b}}
	r.publishProgress(a)
	r.publishProgress(b)
	a.Progress[m.ID] = 0.3
	r.publishProgress(a)
	r.publish()
	a.Progress[m.ID] = 0.4
	r.publishProgress(a)
	if len(p.updates) != 3 {
		t.Fatalf("expected progress, snapshot, progress, got %d messages", len(p.updates))
	}
	first := (<-p.updates).(*progressUpdate)
	middle := (<-p.updates).(snapshot)
	last := (<-p.updates).(*progressUpdate)
	if first.Progress["a"][m.ID] != 0.3 || first.Progress["b"][m.ID] != 0.2 ||
		middle.Clips[0].Progress[m.ID] != 0.3 || last.Progress["a"][m.ID] != 0.4 {
		t.Fatalf("progress crossed snapshot boundary: %+v %+v %+v", first, middle, last)
	}
}

func TestProgressFallsBackForLegacyPeersAndPublishesRelayDemand(t *testing.T) {
	p := &peer{mediaDeltas: true, updates: make(chan any, 8)}
	legacy := &peer{updates: make(chan any, 8)}
	m := &member{publicMember: publicMember{ID: "guest"}, peer: p, token: "guest-token"}
	host := &member{publicMember: publicMember{ID: "host"}, peer: legacy, token: "host-token"}
	c := &clip{
		publicClip: publicClip{ID: "a", Uploader: host.ID, HasSource: true, Ready: []bool{false},
			clipMetadata: clipMetadata{PreferDirect: true, Size: 1}, RelayNeeded: []bool{false},
			Routes: map[string]string{}, Progress: map[string]float64{}},
		requests: map[string][]bool{m.ID: {true}}, deferred: make(map[string]bool),
	}
	r := &room{id: "r", activeClip: c.ID, members: []*member{host, m}, clips: []*clip{c}}
	s := &server{rooms: map[string]*room{r.id: r}, now: time.Now}
	report := func(progress float64, deferred bool) {
		t.Helper()
		s.command(r, m, p, roomCommand{Type: "media_progress", ClipID: c.ID,
			Progress: progress, Route: "relay", Deferred: deferred})
	}
	report(0.1, false)
	report(0.2, false)
	for _, recipient := range []*peer{p, legacy} {
		for _, want := range []float64{0.1, 0.2} {
			if len(recipient.updates) == 0 {
				t.Fatal("missing snapshot")
			}
			view, ok := (<-recipient.updates).(snapshot)
			if !ok || view.Clips[0].Progress[m.ID] != want || !view.Clips[0].RelayNeeded[0] {
				t.Fatal("legacy room lost progress or relay bitmap")
			}
		}
	}
	legacy.mediaDeltas = true
	report(0.3, false)
	report(0.3, true)
	if len(p.updates) != 2 {
		t.Fatal("expected delta followed by plan change")
	}
	if _, ok := (<-p.updates).(*progressUpdate); !ok {
		t.Fatal("expected compact update")
	}
	view := (<-p.updates).(snapshot)
	if view.Clips[0].RelayNeeded[0] || view.UploadFocus != "" || view.DownloadFocus != "" {
		t.Fatal("cache-blocked receiver retained relay demand")
	}
}
