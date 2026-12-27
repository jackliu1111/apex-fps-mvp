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
	extra          map[string]*transferFocus
	id             string
	ctx            context.Context
	cancel         context.CancelFunc
	since          time.Time
	inFlight       int
	served         bool
	awaitingCommit bool
	draining       bool
	drainSince     time.Time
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

// A room may have held a lane for much longer than the requests that were
// running when its queue was edited. Bound the wait from that edit.
func (f *transferFocus) drainExpired(now time.Time) bool {
	return f.draining && now.Sub(f.drainSince) >= maxFirstChunkWait
}

func (f *transferFocus) replaceWriter() {
	f.cancel()
	f.ctx, f.cancel = context.WithCancel(context.Background())
	f.inFlight = 0
	f.draining = false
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
	if c.removing || c.CloudPurged || c.HasSource || !c.announceUntil.IsZero() || c.fullyUploaded() {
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
	if c.removing || c.CloudPurged || !c.HasSource || c.handoff != nil && c.handoff.state == uploadPaused {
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
	if c.removing || c.CloudPurged {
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
		skipOwner := c.isSourceOwner(m) && (c.HasSource || !complete && !c.Recoverable)
		if m.peer == nil || c.paused[m.ID] || skipOwner || (!foreground && c.deferred[m.ID]) {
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
	drain      bool
}

// Iterate in viewing order from the current position, with the explicit
// next clip first, before wrapping to earlier groups. Loose clips fill gaps
// after grouped work. This never changes the actual review queue.
func (r *room) preloads(yield func(*clip) bool) {
	active := r.clip(r.activeClip)
	if active != nil && !yield(active) {
		return
	}
	next := r.clip(r.nextClip)
	if next != nil && next != active && !yield(next) {
		return
	}
	start := slices.Index(r.clips, active) + 1
	for _, grouped := range []bool{true, false} {
		for offset := range r.clips {
			c := r.clips[(start+offset)%len(r.clips)]
			if c != active && c != next && (c.GroupID != "") == grouped && !yield(c) {
				return
			}
		}
	}
}

func (r *room) preloadOrder() []string {
	ids := make([]string, 0, len(r.clips))
	for c := range r.preloads {
		ids = append(ids, c.ID)
	}
	return ids
}

// A new active clip may preempt background work. A queue edit instead
// gives outstanding requests and a pending first commit time to finish.
func (r *room) wanted(lane *transferFocus, now time.Time, eligible func(*clip) bool) focusTarget {
	for c := range r.preloads {
		if !eligible(c) {
			// POST responses can arrive out of order. Do not start another
			// member's upload only to immediately cancel it when this earlier
			// source is announced. Keep any existing useful work running.
			if lane == &r.uploadFocus && !c.PreferDirect && !c.removing && now.Before(c.announceUntil) {
				if current := r.clip(lane.id); current != nil && eligible(current) {
					return focusTarget{room: r, clip: current.ID, drain: lane.draining}
				}
				break
			}
			continue
		}
		if c.ID == r.activeClip {
			return focusTarget{room: r, clip: c.ID, foreground: true}
		}
		// Let the old window finish, but stop the sender/receiver from
		// filling it again. Otherwise a busy connection may never go idle.
		if c.ID != lane.id && (lane.inFlight > 0 || lane.awaitingCommit) && !lane.drainExpired(now) {
			if current := r.clip(lane.id); current != nil && eligible(current) {
				return focusTarget{room: r, clip: current.ID, drain: true}
			}
		}
		return focusTarget{room: r, clip: c.ID}
	}
	return focusTarget{}
}

func (r *room) wantedDownload(upload focusTarget, now time.Time) focusTarget {
	return r.wanted(&r.downloadFocus, now, func(c *clip) bool {
		// An empty bitmap may hold download focus only while this upload
		// can supply the first chunk.
		uploading := upload.room == r && upload.clip == c.ID
		return (slices.Contains(c.Ready, true) || uploading) && r.needsDownload(c, c.ID == r.activeClip, uploading)
	})
}

// Keep at most one additional slow room per direction while it finishes
// its first chunk. The normal ring can continue; all other rooms wait for
// a turn. Avoid replacing an in-flight first request every eight seconds.
func (s *server) schedule(current, slow, preferred *room, now time.Time, lane func(*room) *transferFocus, candidateFor func(*room) focusTarget) (focusTarget, focusTarget) {
	var protected focusTarget
	for _, r := range []*room{slow, current} {
		if r == nil || s.rooms[r.id] != r {
			continue
		}
		f := lane(r)
		if f.id != "" && now.Sub(f.since) >= focusQuantum && !f.due(now) {
			if choice := candidateFor(r); choice.clip == f.id {
				protected = choice
				break
			}
		}
	}

	var held, best focusTarget
	for _, r := range s.rooms {
		if r == protected.room {
			continue
		}
		candidate := candidateFor(r)
		if candidate.room == nil {
			continue
		}
		if r == current {
			held = candidate
			continue
		}
		// A recently rotated room cannot reacquire the lane via clicks.
		if last := lane(r).since; !last.IsZero() && now.Sub(last) < focusQuantum {
			candidate.foreground = false
		}
		if r == preferred && candidate.foreground {
			return candidate, protected
		}
		// Prioritize foreground on a vacant lane; otherwise a stable ring
		// serves even background-only rooms under sustained demand.
		if best.room == nil || (current == nil && candidate.foreground && !best.foreground) ||
			((current != nil || candidate.foreground == best.foreground) && precedes(r, best.room, current)) {
			best = candidate
		}
	}
	// The first stalled room is already protected above. If a second
	// one stalls, the ordinary turn must still rotate for other waiters.
	if held.room != nil && (best.room == nil || now.Sub(lane(current).since) < focusQuantum) {
		return held, protected
	}
	if best.room != nil {
		return best, protected
	}
	return protected, focusTarget{}
}

func precedes(a, b, current *room) bool {
	if current != nil && (a.id > current.id) != (b.id > current.id) {
		return a.id > current.id
	}
	return a.id < b.id
}

// The room still takes one turn in the global ring. Within that turn
// each uploader can supply one clip. Keep live contexts when another
// sender becomes primary so an unfinished PUT is never restarted for it.
func (f *transferFocus) lane(id string) *transferFocus {
	if id == f.id {
		return f
	}
	return f.extra[id]
}

func (f *transferFocus) parallelIDs() []string {
	var ids []string
	for id := range f.extra {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	return ids
}

func (f *transferFocus) revokeAll(now time.Time) {
	for _, lane := range f.extra {
		lane.assign("", now)
	}
	f.assign("", now)
}

func (f *transferFocus) grant(r *room, regular, protected focusTarget, now time.Time) bool {
	var target focusTarget
	if regular.room == r {
		target = regular
	} else if protected.room == r {
		target = protected
	}
	changed := target.clip != f.id || target.drain != f.draining
	if target.clip == "" {
		f.revokeAll(now)
		return changed
	}
	if f.extra == nil {
		f.extra = make(map[string]*transferFocus)
	}
	if target.clip != f.id {
		spare := f.extra
		since, served := f.since, f.served
		if f.id != "" {
			old := *f
			old.extra = nil
			old.draining = false
			spare[old.id] = &old
		} else {
			since = now
			served = false
		}
		next := spare[target.clip]
		delete(spare, target.clip)
		if next == nil {
			next = &transferFocus{}
			next.assign(target.clip, now)
		}
		*f = *next
		f.extra = spare
		f.since = since
		f.served = served || next.served
	}
	if target.drain && !f.draining {
		f.drainSince = now
	}
	f.draining = target.drain
	used := map[string]bool{r.clip(f.id).laneOwner(): true}
	keep := make(map[string]bool)
	for c := range r.preloads {
		if used[c.laneOwner()] || c.removing {
			continue
		}
		if f == &r.uploadFocus {
			if !r.canUpload(c) {
				continue
			}
		} else {
			uploading := r.uploadFocus.lane(c.ID) != nil
			if (!uploading && !slices.Contains(c.Ready, true)) || !r.needsDownload(c, c.ID == r.activeClip, uploading) {
				continue
			}
		}
		used[c.laneOwner()] = true
		keep[c.ID] = true
		if f.extra[c.ID] == nil {
			lane := &transferFocus{}
			lane.assign(c.ID, now)
			f.extra[c.ID] = lane
			changed = true
		}
	}
	for id, lane := range f.extra {
		if !keep[id] {
			lane.assign("", now)
			delete(f.extra, id)
			changed = true
		}
	}
	return changed
}

// Update both global leases before publishing to affected rooms. A room's
// local candidates prefer its active clip, then playlist order.
func (s *server) publishLocked(updated *room, preempt bool) {
	if updated != nil {
		updated.refreshRelayNeeds()
		for _, c := range updated.clips {
			s.refreshAutoPurgeLocked(updated, c, s.now())
		}
	}
	var preferred *room
	if preempt {
		preferred = updated
	}
	now := s.now()
	upload, slowUpload := s.schedule(s.uploadRoom, s.slowUploadRoom, preferred, now, func(r *room) *transferFocus { return &r.uploadFocus }, func(r *room) focusTarget {
		return r.wanted(&r.uploadFocus, now, r.canUpload)
	})
	download, slowDownload := s.schedule(s.downloadRoom, s.slowDownloadRoom, preferred, now, func(r *room) *transferFocus { return &r.downloadFocus }, func(r *room) focusTarget {
		if slowUpload.room == r {
			return r.wantedDownload(slowUpload, now)
		}
		return r.wantedDownload(upload, now)
	})
	s.uploadRoom, s.downloadRoom = upload.room, download.room
	s.slowUploadRoom, s.slowDownloadRoom = slowUpload.room, slowDownload.room

	for _, r := range s.rooms {
		upChanged := r.uploadFocus.grant(r, upload, slowUpload, now)
		downChanged := r.downloadFocus.grant(r, download, slowDownload, now)
		if r == updated || upChanged || downChanged {
			r.publish()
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
