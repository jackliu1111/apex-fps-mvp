package main

import (
	"context"
	"io"
	"slices"
	"time"
)

const (
	focusQuantum      = 8 * time.Second
	maxFirstChunkWait = 2 * time.Minute
)

// A focus lease is shared by every streaming HTTP request for one direction.
// Reassigning it cancels the old streams even if a proxy keeps them connected.
type transferFocus struct {
	id             string
	ctx            context.Context
	cancel         context.CancelFunc
	since          time.Time
	inFlight       int
	served         bool
	awaitingCommit bool
}

func (f *transferFocus) assign(id string, now time.Time) {
	if id == f.id {
		return
	}
	if f.cancel != nil {
		f.cancel()
	}
	// Changing clips cancels HTTP requests, but does not renew the room's turn.
	since, served := now, false
	if f.id != "" && id != "" {
		since, served = f.since, f.served
	}
	*f = transferFocus{id: id, since: since, served: served}
	if id != "" {
		f.ctx, f.cancel = context.WithCancel(context.Background())
	}
}

// Do not repeatedly abort a slow connection before even one chunk can
// finish. A stalled request still has a hard upper bound on its lease.
func (f *transferFocus) due(now time.Time) bool {
	elapsed := now.Sub(f.since)
	return elapsed >= focusQuantum && (f.served || elapsed >= maxFirstChunkWait || (f.inFlight == 0 && !f.awaitingCommit))
}

func (f *transferFocus) begin() context.Context {
	f.inFlight++
	return f.ctx
}

func (f *transferFocus) finish(lease context.Context, success bool) {
	if f.ctx == lease {
		f.inFlight--
		f.served = f.served || success
	}
}

// The proxy may buffer the entire response. Only a later increase in
// durable media progress should release the receiver's first-chunk grace.
func (f *transferFocus) finishDownload(lease context.Context, delivered bool) {
	if f.ctx != lease {
		return
	}
	f.inFlight--
	if delivered && !f.served {
		f.awaitingCommit = true
	}
}

func (c *clip) fullyUploaded() bool {
	return !slices.Contains(c.Ready, false)
}

// Source availability is independent of whether any peer needs cloud bytes.
// Disconnecting and replacing an uploader's socket clears HasSource.
func (r *room) interrupted(c *clip) bool {
	if c.removing || c.HasSource || c.fullyUploaded() {
		return false
	}
	if !c.PreferDirect {
		return true
	}
	return slices.ContainsFunc(r.members, func(m *member) bool {
		return m.peer != nil && c.Progress[m.ID] < 1
	})
}

func (r *room) canUpload(c *clip) bool {
	if c.removing || !c.HasSource {
		return false
	}
	for index, ready := range c.Ready {
		if !ready && (!c.PreferDirect || c.RelayNeeded[index]) {
			return true
		}
	}
	return false
}

func (r *room) needsDownload(c *clip, foreground, uploading bool) bool {
	if c.removing {
		return false
	}
	target := 1.0
	complete := c.fullyUploaded()
	if !complete && !uploading {
		var available int64
		for index, ready := range c.Ready {
			if ready {
				_, size := c.chunkRange(index)
				available += size
			}
		}
		target = float64(available) / float64(c.Size)
	}
	for _, m := range r.members {
		skipOwner := m.ID == c.Uploader && (!complete || c.HasSource)
		if m.peer == nil || skipOwner || (!foreground && c.deferred[m.ID]) {
			continue
		}
		if c.PreferDirect && !m.peer.legacy {
			// A partial direct cache may contain more bytes than the server.
			// Only the requested indices reveal whether a download is useful.
			for index, missing := range c.requests[m.ID] {
				if missing && !c.deferred[m.ID] && (uploading || c.Ready[index]) {
					return true
				}
			}
		} else if c.Progress[m.ID] < target {
			return true
		}
	}
	return false
}

type focusTarget struct {
	room       *room
	clip       string
	foreground bool
}

func (r *room) wantedUpload() focusTarget {
	if active := r.clip(r.activeClip); active != nil && r.canUpload(active) {
		return focusTarget{r, active.ID, true}
	}
	for _, c := range r.clips {
		if r.canUpload(c) {
			return focusTarget{r, c.ID, false}
		}
	}
	return focusTarget{}
}

func (r *room) wantedDownload(upload focusTarget) focusTarget {
	eligible := func(c *clip, foreground bool) bool {
		// An empty bitmap may hold download focus only while the matching
		// upload can supply its first chunk.
		uploading := upload.room == r && upload.clip == c.ID
		return (slices.Contains(c.Ready, true) || uploading) && r.needsDownload(c, foreground, uploading)
	}
	if active := r.clip(r.activeClip); active != nil && eligible(active, true) {
		return focusTarget{r, active.ID, true}
	}
	for _, c := range r.clips {
		if eligible(c, false) {
			return focusTarget{r, c.ID, false}
		}
	}
	return focusTarget{}
}

// Equal-priority rooms form a ring in ID order, independent of Go map
// iteration order. Keep the current lease until due, then pick its successor.
func (s *server) chooseFocus(current, preferred *room, now time.Time, lane func(*room) *transferFocus, candidateFor func(*room) focusTarget) focusTarget {
	var best, held focusTarget
	for _, r := range s.rooms {
		candidate := candidateFor(r)
		if candidate.room == nil {
			continue
		}
		if r == current {
			held = candidate
			continue
		}
		// A room that just yielded this lane cannot immediately take it
		// back by repeatedly selecting or reordering clips.
		if last := lane(r).since; !last.IsZero() && now.Sub(last) < focusQuantum {
			candidate.foreground = false
		}
		if r == preferred && candidate.foreground {
			return candidate
		}
		if best.room == nil || (candidate.foreground && !best.foreground) ||
			(candidate.foreground == best.foreground && precedes(r, best.room, current)) {
			best = candidate
		}
	}
	if best.room == nil {
		return held
	}
	if held.room == nil || best.foreground && !held.foreground {
		return best
	}
	f := lane(current)
	if !f.due(now) {
		return held
	}
	// Preserve active-clip priority while useful work is happening.
	// An idle lane (e.g. a cache-blocked peer) must also serve background work.
	if held.foreground && !best.foreground && f.served && f.inFlight > 0 {
		return held
	}
	return best
}

func precedes(a, b, current *room) bool {
	if current != nil && (a.id > current.id) != (b.id > current.id) {
		return a.id > current.id
	}
	return a.id < b.id
}

// Update both global leases before publishing to affected rooms. A room's
// local candidates prefer its active clip, then playlist order.
func (s *server) publishLocked(updated *room, preempt bool) {
	if updated != nil {
		updated.refreshRelayNeeds()
	}
	var preferred *room
	if preempt {
		preferred = updated
	}
	now := s.now()
	upload := s.chooseFocus(s.uploadRoom, preferred, now, func(r *room) *transferFocus { return &r.uploadFocus }, (*room).wantedUpload)
	download := s.chooseFocus(s.downloadRoom, preferred, now, func(r *room) *transferFocus { return &r.downloadFocus }, func(r *room) focusTarget {
		return r.wantedDownload(upload)
	})
	s.uploadRoom, s.downloadRoom = upload.room, download.room

	for _, r := range s.rooms {
		up, down := "", ""
		if upload.room == r {
			up = upload.clip
		}
		if download.room == r {
			down = download.clip
		}
		changed := up != r.uploadFocus.id || down != r.downloadFocus.id
		r.uploadFocus.assign(up, now)
		r.downloadFocus.assign(down, now)
		if r == updated || changed {
			r.publish()
		}
	}
}

func (r *room) promoteReorderedClip(reordered []*clip) {
	active := r.clip(r.activeClip)
	before, after := slices.Index(r.clips, active), slices.Index(reordered, active)
	if after <= 0 {
		return
	}
	for _, c := range reordered[:after] {
		if slices.Index(r.clips, c) > before && (r.canUpload(c) || r.needsDownload(c, true, false)) {
			r.activeClip = c.ID
			return
		}
	}
}

type leasedReader struct {
	ctx context.Context
	io.Reader
}

func (r leasedReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

// Deadlines interrupt a Read or Write already blocked in net/http. Wait for
// the callback if it started, so it cannot access the response after return.
func interruptOnFocusChange(ctx context.Context, deadline func(time.Time) error) func() {
	done := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(done)
		deadline(time.Now())
	})
	return func() {
		if !stop() {
			<-done
		}
	}
}
