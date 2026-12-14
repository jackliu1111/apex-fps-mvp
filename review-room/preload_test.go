package main

import (
	"slices"
	"testing"
	"time"
)

func preloadFixture(n int) (*server, []*room, *time.Time) {
	now := time.Unix(0, 0)
	s := &server{rooms: map[string]*room{}, now: func() time.Time { return now }}
	rooms := make([]*room, n)
	for i := range rooms {
		r := &room{id: string(rune('A' + i)), active: now, activeClip: "current", members: []*member{
			{publicMember: publicMember{ID: "sender"}, peer: &peer{updates: make(chan any, 128)}},
			{publicMember: publicMember{ID: "viewer"}, peer: &peer{updates: make(chan any, 128)}},
		}}
		for _, id := range []string{"current", "left", "right"} {
			r.clips = append(r.clips, &clip{publicClip: publicClip{
				ID: id, Uploader: "sender", clipMetadata: clipMetadata{Size: 10}, ChunkSize: 10,
				Ready: []bool{false}, HasSource: true, Progress: map[string]float64{}, Routes: map[string]string{},
			}})
		}
		s.rooms[r.id] = r
		rooms[i] = r
		s.publishLocked(r, false)
	}
	return s, rooms, &now
}

func TestFirstChunkDoesNotBlockAnotherRoom(t *testing.T) {
	s, rooms, now := preloadFixture(3)
	a, b, c := rooms[0], rooms[1], rooms[2]
	first := a.uploadFocus.begin()
	*now = now.Add(focusQuantum + time.Second)
	s.sweepLocked()
	if first.Err() != nil || a.uploadFocus.id != "current" || b.uploadFocus.id != "current" || c.uploadFocus.id != "" {
		t.Fatalf("after 9s, expected first chunk protected and one other room uploading, got %q %q %q", a.uploadFocus.id, b.uploadFocus.id, c.uploadFocus.id)
	}
	a.uploadFocus.finish(first, true)
	s.publishLocked(a, false)
	if a.uploadFocus.id != "" || b.uploadFocus.id != "current" {
		t.Fatal("finished first chunk did not release the extra slot")
	}
}

func TestReorderKeepsUsefulInFlightBackgroundWork(t *testing.T) {
	s, rooms, _ := preloadFixture(1)
	r := rooms[0]
	r.clips[0].Ready[0] = true
	r.clips[0].Progress["viewer"] = 1
	s.publishLocked(r, false)
	lease := r.uploadFocus.begin()
	r.clips[1], r.clips[2] = r.clips[2], r.clips[1]
	s.publishLocked(r, false)
	if lease.Err() != nil || r.uploadFocus.id != "left" {
		t.Fatal("sorting cancelled a useful in-flight upload")
	}
	r.uploadFocus.finish(lease, true)
	s.publishLocked(r, false)
	if r.uploadFocus.id != "right" {
		t.Fatalf("new priority was not applied at a safe boundary: %q", r.uploadFocus.id)
	}
}

func TestPlanPrefersUpcomingViewsNextGroupAndPinnedClip(t *testing.T) {
	s, rooms, _ := preloadFixture(1)
	r := rooms[0]
	r.clips = nil
	for _, item := range []struct{ id, group string }{
		{"earlier", "one"}, {"current", "one"}, {"view", "one"}, {"next", "two"}, {"later", "two"}, {"loose", ""},
	} {
		r.clips = append(r.clips, &clip{publicClip: publicClip{ID: item.id, GroupID: item.group,
			Uploader: "sender", Ready: []bool{false}, HasSource: true, clipMetadata: clipMetadata{Size: 10}, Progress: map[string]float64{}}})
	}
	check := func(want []string) {
		t.Helper()
		order := r.preloadOrder()
		if !slices.Equal(order, want) {
			t.Fatalf("want preload order %v, got %v", want, order)
		}
		if r.activeClip != "current" || r.clips[0].ID != "earlier" {
			t.Fatal("preload plan changed viewing order")
		}
	}
	check([]string{"current", "view", "next", "later", "earlier", "loose"})
	r.nextClip = "loose"
	check([]string{"current", "loose", "view", "next", "later", "earlier"})
	// As each client finishes, use the same order as the direct receiver.
	for _, id := range r.preloadOrder() {
		s.publishLocked(r, false)
		if r.uploadFocus.id != id || r.downloadFocus.id != id {
			t.Fatalf("expected %s, got %s and %s", id, r.uploadFocus.id, r.downloadFocus.id)
		}
		c := r.clip(id)
		c.Ready[0] = true
		c.Progress["viewer"] = 1
	}
	s.publishLocked(r, false)
	if r.uploadFocus.id != "" || r.downloadFocus.id != "" {
		t.Fatal("finished clips kept a lease")
	}
}

func TestBackgroundGetsTurnsUnderContinuousForegroundDemand(t *testing.T) {
	s, rooms, now := preloadFixture(5)
	rooms[3].activeClip = ""
	turns := make(map[string]int)
	for i := 0; i < 15; i++ {
		current := s.uploadRoom
		turns[current.id]++
		if current != s.downloadRoom {
			t.Fatal("available full duplex work did not advance")
		}
		current.uploadFocus.served = true
		current.downloadFocus.served = true
		// Active flows can have several concurrent chunks, even after the first commit.
		current.uploadFocus.inFlight = 2
		current.downloadFocus.inFlight = 2
		*now = now.Add(focusQuantum + time.Millisecond)
		s.sweepLocked()
	}
	for _, r := range rooms {
		if turns[r.id] != 3 {
			t.Fatalf("uneven turns under continuous demand: %v", turns)
		}
	}
}

func TestBoundedSlowSlotAndExpiredLease(t *testing.T) {
	s, rooms, now := preloadFixture(4)
	a := rooms[0]
	first := a.uploadFocus.begin()
	for count := 0; count < 4; count++ {
		*now = now.Add(focusQuantum + time.Millisecond)
		s.sweepLocked()
		if s.slowUploadRoom != a || s.uploadRoom == a || first.Err() != nil {
			t.Fatal("stalled upload lost its protected turn")
		}
		live := 0
		for _, r := range rooms {
			if r.uploadFocus.id != "" {
				live++
			}
		}
		if live != 2 {
			t.Fatalf("unexpected parallel room count %d", live)
		}
	}
	*now = now.Add(maxFirstChunkWait)
	s.sweepLocked()
	if first.Err() == nil || s.slowUploadRoom != nil {
		t.Fatal("stalled upload kept a second grant after the limit")
	}
}

func TestSecondStallCannotLockOutOtherRooms(t *testing.T) {
	s, rooms, now := preloadFixture(3)
	first := rooms[0].uploadFocus.begin()
	*now = now.Add(focusQuantum)
	s.sweepLocked()
	if s.uploadRoom != rooms[1] || s.slowUploadRoom != rooms[0] {
		t.Fatal("second room did not get a turn")
	}
	second := rooms[1].uploadFocus.begin()
	*now = now.Add(focusQuantum)
	s.sweepLocked()
	if first.Err() != nil || second.Err() == nil || s.uploadRoom != rooms[2] || s.slowUploadRoom != rooms[0] {
		t.Fatal("two stalled uploads prevented a third room from starting")
	}
}

func TestSelectingCurrentClipDoesNotConsumeNext(t *testing.T) {
	s, rooms, _ := preloadFixture(1)
	r := rooms[0]
	r.nextClip = "right"
	if err := s.applyClipCommand(r, r.members[0], roomCommand{Type: "select_clip", ClipID: r.activeClip}); err != "" {
		t.Fatal(err)
	}
	if r.nextClip != "right" || r.arrangementVersion != 0 {
		t.Fatal("selecting the current clip cleared the pending next clip")
	}
}

func TestPrioritizingAnotherClipDrainsBothRelayWindows(t *testing.T) {
	s, rooms, _ := preloadFixture(1)
	r := rooms[0]
	r.clips[0].Ready[0] = true
	r.clips[0].Progress["viewer"] = 1
	// Both background clips have upload work and an available download.
	for _, c := range r.clips[1:] {
		c.Ready = []bool{true, false}
		c.ChunkSize = 5
	}
	s.publishLocked(r, false)
	up := r.uploadFocus.begin()
	down := r.downloadFocus.begin()
	r.nextClip = "right"
	s.publishLocked(r, false)
	snap := r.snapshot()
	if !snap.DrainUpload || !snap.DrainDownload || snap.UploadFocus != "left" || snap.DownloadFocus != "left" {
		t.Fatalf("old request windows must drain, got up=%q/%t and down=%q/%t", snap.UploadFocus, snap.DrainUpload, snap.DownloadFocus, snap.DrainDownload)
	}
	if up.Err() != nil || down.Err() != nil {
		t.Fatal("pending requests were cancelled")
	}
	r.downloadFocus.finishDownload(down, true)
	r.uploadFocus.finish(up, true)
	s.publishLocked(r, false)
	if r.uploadFocus.id != "right" || r.uploadFocus.draining || !r.downloadFocus.draining {
		t.Fatal("a pending browser commit held up the next upload or lost its download grant")
	}
	if msg := s.applyClipCommand(r, r.members[1], roomCommand{Type: "media_progress", ClipID: "left", Route: "relay", Progress: 0.5}); msg != "" {
		t.Fatal(msg)
	}
	if r.downloadFocus.id != "right" || r.downloadFocus.draining {
		t.Fatal("new priority not applied after the last commit")
	}
}

func TestAbandonedCommitDoesNotPinSingleRoom(t *testing.T) {
	s, rooms, now := preloadFixture(1)
	r := rooms[0]
	r.clips[0].Ready[0] = true
	r.clips[0].Progress["viewer"] = 1
	r.clips[1].Ready[0] = true
	s.publishLocked(r, false)
	lease := r.downloadFocus.begin()
	r.downloadFocus.finishDownload(lease, true)
	r.nextClip = "right"
	s.publishLocked(r, false)
	if !r.downloadFocus.draining || r.downloadFocus.id != "left" {
		t.Fatal("first browser commit should be protected")
	}
	*now = now.Add(maxFirstChunkWait)
	s.sweepLocked()
	if r.downloadFocus.draining || r.downloadFocus.id != "right" {
		t.Fatal("missing commit pinned this room forever")
	}
}

func TestStalledRelayDrainReleasesSingleRoomAndIgnoresLateCompletion(t *testing.T) {
	s, rooms, now := preloadFixture(1)
	r := rooms[0]
	r.clips[0].Ready[0] = true
	r.clips[0].Progress["viewer"] = 1
	for _, c := range r.clips[1:] {
		c.Ready = []bool{true, false}
		c.ChunkSize = 5
	}
	s.publishLocked(r, false)
	// A busy room may have held the same turn for minutes before editing.
	*now = now.Add(2 * maxFirstChunkWait)
	up, down := r.uploadFocus.begin(), r.downloadFocus.begin()
	r.nextClip = "right"
	s.publishLocked(r, false)
	*now = now.Add(maxFirstChunkWait - time.Second)
	s.sweepLocked()
	s.publishLocked(r, false)
	if !r.uploadFocus.draining || !r.downloadFocus.draining || up.Err() != nil || down.Err() != nil {
		t.Fatal("a prior turn consumed the new drain's grace period")
	}
	*now = now.Add(time.Second)
	s.sweepLocked()
	if up.Err() == nil || down.Err() == nil || r.uploadFocus.id != "right" || r.downloadFocus.id != "right" {
		t.Fatal("stalled relay requests pinned the only room after the drain deadline")
	}
	retryUp, retryDown := r.uploadFocus.begin(), r.downloadFocus.begin()
	r.uploadFocus.finish(up, false)
	r.downloadFocus.finishDownload(down, true)
	if r.uploadFocus.inFlight != 1 || r.downloadFocus.inFlight != 1 || r.downloadFocus.awaitingCommit {
		t.Fatal("late results changed the replacement requests")
	}
	r.uploadFocus.finish(retryUp, true)
	r.downloadFocus.finishDownload(retryDown, false)
	if r.uploadFocus.inFlight != 0 || r.downloadFocus.inFlight != 0 || r.downloadFocus.awaitingCommit {
		t.Fatal("aborted retry retained an outstanding request or commit")
	}
}
