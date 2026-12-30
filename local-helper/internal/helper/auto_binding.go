package helper

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"
)

var (
	errBindingChanged = errors.New("自动上传状态已变化，请刷新后重试")
	errBindingWatch   = errors.New("请先选择录像监听目录")
)

// AutoUploadStatus is the only binding state exposed to the tray and the two
// sites. Generation is a revision for optimistic concurrency, never a credential.
type AutoUploadStatus struct {
	Active     bool   `json:"active"`
	Generation uint64 `json:"generation"`
	Origin     string `json:"origin,omitempty"`
	BasePath   string `json:"basePath,omitempty"`
	RoomID     string `json:"roomId,omitempty"`
	Name       string `json:"name,omitempty"`
	Member     string `json:"member,omitempty"`
	autoProgress
}

type autoProgress struct {
	Stage       string `json:"stage,omitempty"`
	RecordingID string `json:"recordingId,omitempty"`
	Index       int    `json:"index,omitempty"`
	Count       int    `json:"count,omitempty"`
	Percent     int    `json:"percent,omitempty"`
	BytesPerSec int64  `json:"bytesPerSec,omitempty"`
	Error       string `json:"error,omitempty"`
}

type autoBinding struct {
	queue      *offlineQueue
	area       *stagingArea
	mu         sync.Mutex
	closed     bool
	generation uint64
	current    *autoLease
	pending    *autoLease
	wg         sync.WaitGroup
}

// Every activation owns a fresh context descended from the watch grant.
// Revocation cancels this lease, including transfers already waiting to retry.
// Manual submissions own an independent session even for the same destination.
type autoLease struct {
	ctx            context.Context
	cancel         context.CancelFunc
	revision       uint64
	startedMs      int64
	session        *ingestSession
	target         ingestTarget
	attempt        string
	admitMu        sync.Mutex
	reservedMember string

	mu      sync.Mutex
	cutting autoProgress
	pending []autoDelivery
}

type autoDelivery struct {
	id           string
	index, count int
}

func newAutoBinding(s *Server) *autoBinding {
	// A stale browser page cannot act on a new helper process. Keep counters
	// within JavaScript's exact integer range, including subsequent increments.
	var boot [8]byte
	rand.Read(boot[:])
	b := &autoBinding{queue: s.offline, area: s.staging, generation: binary.LittleEndian.Uint64(boot[:]) >> 16}
	s.staging.boundTarget = b.manualTarget
	return b
}

func (b *autoBinding) revokeLocked() {
	if b.pending != nil {
		b.pending.cancel()
		b.pending = nil
	}
	if b.current != nil {
		b.current.cancel()
		b.current = nil
	}
	b.generation++
	b.area.server.viewers.notify()
}

func (b *autoBinding) close() {
	b.mu.Lock()
	b.closed = true
	b.revokeLocked()
	b.mu.Unlock()
	b.wg.Wait()
}

func (b *autoBinding) manualTarget(room roomAddress, generation uint64) (ingestTarget, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	l := b.current
	if l == nil || l.session == nil || l.session.owner != "" || generation != b.generation || l.ctx.Err() != nil || l.session.roomAddress != room {
		return ingestTarget{}, false
	}
	return l.session.manualTarget, true
}

func (b *autoBinding) roomClosed(room roomAddress) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if l := b.current; l != nil && l.session != nil && l.session.roomAddress == room {
		b.revokeLocked()
	}
}

func (s *Server) AutoUploadStatus() AutoUploadStatus {
	b := s.binding
	if b == nil {
		return AutoUploadStatus{}
	}
	b.mu.Lock()
	state := AutoUploadStatus{Generation: b.generation}
	l := b.current
	if l == nil || l.ctx.Err() != nil {
		b.mu.Unlock()
		return state
	}
	if l.session == nil {
		b.mu.Unlock()
		state.Stage = "connecting"
		state.Member = l.target.member
		state.Origin, state.BasePath, state.RoomID, state.Name = l.target.Origin, l.target.BasePath, l.target.RoomID, l.target.Name
		return state
	}
	state.Active = true
	state.Member = l.session.owner
	state.Origin, state.BasePath, state.RoomID, state.Name = l.session.Origin, l.session.BasePath, l.session.RoomID, l.session.manualTarget.Name
	b.mu.Unlock()
	state.autoProgress = l.progress()
	return state
}

func (l *autoLease) progress() autoProgress {
	l.mu.Lock()
	defer l.mu.Unlock()
	p := l.cutting
	kept := l.pending[:0]
	for _, d := range l.pending {
		job, ok := l.session.area.delivery(d.id)
		if !ok || job.State.terminal() {
			if ok && job.State == uploadFailed && p.Stage == "" {
				p = autoProgress{RecordingID: job.RecordingID, Stage: "failed", Error: job.Error}
			}
			continue
		}
		if len(kept) == 0 {
			p = autoProgress{Stage: string(job.State), RecordingID: job.RecordingID, Index: d.index, Count: d.count,
				Percent: int(100 * job.Sent / job.Size), BytesPerSec: job.BytesPerSec, Error: job.Error}
		}
		kept = append(kept, d)
	}
	l.pending = kept
	return p
}

func (s *Server) StopAutoUpload(generation uint64) error {
	b := s.binding
	if b == nil {
		return errBindingWatch
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed || generation != b.generation {
		return errBindingChanged
	}
	b.revokeLocked()
	return nil
}

func (s *Server) StartAutoUpload(ctx context.Context, origin, basePath, roomID, name, pass string, generation uint64) error {
	return s.binding.start(ctx, ingestTarget{Origin: origin, BasePath: basePath, RoomID: roomID, Name: name, Pass: pass}, generation)
}

func (b *autoBinding) start(ctx context.Context, target ingestTarget, generation uint64) error {
	return b.prepare(ctx, target, generation, "", true)
}

func (b *autoBinding) memberLeft(room roomAddress, member string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if l := b.current; l != nil && l.target.address() == room && l.owner() == member {
		b.revokeLocked()
	}
}

func (l *autoLease) owner() string {
	if l.session != nil {
		return l.session.owner
	}
	return l.target.member
}

func (s *Server) stopFromPage(ctx context.Context, origin string, generation uint64, t ingestTarget) error {
	b := s.binding
	b.mu.Lock()
	l := b.current
	if b.generation != generation || l == nil {
		b.mu.Unlock()
		return errBindingChanged
	}
	room, member := l.target.address(), l.owner()
	direct := TokensEqual(t.Control, l.target.Control)
	b.mu.Unlock()
	if !direct {
		if member == "" {
			return errScopeReadOnly
		}
		if t.MemberToken != "" {
			if !s.authorizeTarget(ctx, origin, "", &t) || t.address() != room || t.member != member {
				return errScopeReadOnly
			}
		} else {
			v, ok := s.viewerByControl(ctx, origin, t.Control)
			if !ok || v.roomAddress != room || v.Member != member {
				return errScopeReadOnly
			}
		}
	}
	return s.StopAutoUpload(generation)
}

func (b *autoBinding) prepare(ctx context.Context, target ingestTarget, generation uint64, replaceControl string, native bool) error {
	target.Name = strings.TrimSpace(target.Name)
	if b == nil {
		return errBindingWatch
	}
	if !target.valid(b.area.server.cfg.ExtraOrigins) {
		return errUploadRejected
	}
	q := b.queue
	q.mu.Lock()
	if q.closed || !q.state.Enabled || q.ctx == nil || !q.currentRoot() {
		q.mu.Unlock()
		return errBindingWatch
	}
	watch, revision := q.ctx, q.state.Revision
	q.mu.Unlock()

	attempt, err := randomWriteID()
	if err != nil {
		return err
	}
	l := &autoLease{revision: revision, target: target, attempt: attempt}
	b.mu.Lock()
	previous := b.current
	if b.closed || generation != b.generation || watch.Err() != nil || b.pending != nil ||
		previous != nil && !native && !TokensEqual(previous.target.Control, replaceControl) {
		b.mu.Unlock()
		return errBindingChanged
	}
	// Keep the old destination active until the new room has admitted its owner.
	if previous == nil {
		b.generation++
		b.current = l
		b.area.server.viewers.notify()
	} else {
		b.pending = l
	}
	l.ctx, l.cancel = context.WithCancel(watch)
	b.wg.Add(1)
	b.mu.Unlock()

	joinStarted := time.Now()
	join, cancel := context.WithTimeout(l.ctx, 20*time.Second)
	stop := context.AfterFunc(ctx, cancel)
	session, err := b.area.joinIngest(join, target)
	stop()
	cancel()

	// Establish a fresh boundary only after the room accepted this binding.
	// Never hold the binding lock during filesystem I/O.
	q.mu.Lock()
	defer q.mu.Unlock()
	inventoryOK := err == nil && l.ctx.Err() == nil && q.ctx == watch && q.rememberPresentLocked()
	b.mu.Lock()
	if err != nil || b.current != l && b.pending != l || l.ctx.Err() != nil || ctx.Err() != nil {
		l.cancel()
		if b.pending == l {
			b.pending = nil
		}
		if b.current == l {
			b.revokeLocked()
		}
		b.mu.Unlock()
		if session != nil {
			go b.leave(session)
		} else {
			b.wg.Done()
		}
		if err != nil && !errors.Is(err, context.Canceled) {
			return err
		}
		return errBindingChanged
	}
	if b.pending == l {
		previous.cancel()
		b.pending = nil
		b.current = l
		b.generation++
	}
	session.expire = l.cancel
	l.session = session
	l.startedMs = time.Now().UnixMilli()
	q.importAttempt = ""
	if inventoryOK {
		q.importAttempt = l.attempt
		context.AfterFunc(l.ctx, func() {
			q.mu.Lock()
			defer q.mu.Unlock()
			if q.importAttempt == l.attempt {
				q.importAttempt = ""
			}
		})
	}
	b.area.server.viewers.notify()
	b.mu.Unlock()
	go b.maintain(l, joinStarted)
	return nil
}

func (b *autoBinding) maintain(l *autoLease, joined time.Time) {
	defer b.leave(l.session)
	// The room grants an assistant a 90-second lease. Count from request
	// start so an unavailable server cannot silently extend that authority.
	expiry := time.AfterFunc(time.Until(joined.Add(ingestLease)), l.cancel)
	defer expiry.Stop()
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	for l.ctx.Err() == nil {
		select {
		case <-l.ctx.Done():
		case <-tick.C:
			start := time.Now()
			if err := l.session.pulse(l.ctx); err == nil {
				expiry.Reset(time.Until(start.Add(ingestLease)))
			} else if errors.Is(err, errUploadGone) {
				l.cancel()
			}
		}
	}
	b.mu.Lock()
	if b.current == l {
		b.revokeLocked()
	}
	b.mu.Unlock()
}

func (b *autoBinding) leave(session *ingestSession) {
	defer b.wg.Done()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	_ = session.leave(ctx)
}

func (s *Server) handleAutoUpload(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeRecordings(w, r) {
		return
	}
	if !validUploadOrigin(r.Header.Get("Origin"), s.cfg.ExtraOrigins) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if s.binding == nil {
		writeJSON(w, 503, apiError{Code: "unavailable", Error: "自动上传暂不可用"})
		return
	}
	if r.Method == http.MethodPost {
		var req struct {
			ingestTarget
			Action         string  `json:"action"`
			ViewerID       string  `json:"viewerId"`
			ReplaceControl string  `json:"replaceControl"`
			Generation     *uint64 `json:"generation"`
		}
		if !decodeUpload(w, r, &req) || req.Generation == nil || req.MemberToken != "" && req.Origin != r.Header.Get("Origin") {
			stageError(w, errUploadRejected)
			return
		}
		var err error
		switch req.Action {
		case "start":
			if !s.authorizeTarget(r.Context(), r.Header.Get("Origin"), req.ViewerID, &req.ingestTarget) {
				stageError(w, errUploadGone)
				return
			}
			err = s.binding.prepare(r.Context(), req.ingestTarget, *req.Generation, req.ReplaceControl, false)
		case "stop":
			err = s.stopFromPage(r.Context(), r.Header.Get("Origin"), *req.Generation, req.ingestTarget)
		default:
			err = errUploadRejected
		}
		if err != nil {
			if errors.Is(err, errUploadGone) {
				writeJSON(w, http.StatusGone, apiError{Code: "room_expired", Error: "请检查房间号、口令或重新连接复盘房"})
				return
			}
			stageError(w, err)
			return
		}
	}
	response := struct {
		AutoUploadStatus
		Viewers     *[]roomViewer `json:"viewers,omitempty"`
		RecentRooms []recentRoom  `json:"recentRooms,omitempty"`
	}{AutoUploadStatus: s.AutoUploadStatus()}
	origin := r.Header.Get("Origin")
	if origin+"/" == s.cfg.Pages.workspace || origin+"/" == DefaultWorkspaceURL || origin+"/" == AltWorkspaceURL {
		viewers := s.workspaceViewers(origin)
		response.Viewers = &viewers
		response.RecentRooms = s.recentRooms(origin)
	}
	writeJSON(w, http.StatusOK, response)
}
