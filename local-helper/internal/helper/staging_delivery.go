package helper

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"slices"
	"sync"
	"time"
)

type deliveryRequest struct {
	ingestTarget
	BindingGeneration uint64 `json:"bindingGeneration,omitempty"`
	ArtifactID        string `json:"artifactId"`
	OperationID       string `json:"operationId"`
	BytesPerSec       int64  `json:"bytesPerSec"`
	RestoreClipID     string `json:"restoreClipId,omitempty"`
}

// Only completed deliveries persist, with no credentials or replay authority.
type deliveryView struct {
	stageKey
	roomAddress
	ID           string      `json:"id"`
	Member       string      `json:"member,omitempty"`
	InvitationID string      `json:"invitationId,omitempty"`
	OperationID  string      `json:"operationId"`
	ArtifactID   string      `json:"artifactId"`
	ClipID       string      `json:"clipId,omitempty"`
	ActualRange  stageRange  `json:"actualRange"`
	Fingerprint  string      `json:"fingerprint"`
	Size         int64       `json:"size"`
	Sent         int64       `json:"sent"`
	BytesPerSec  int64       `json:"bytesPerSec"`
	State        uploadState `json:"state"`
	Error        string      `json:"error,omitempty"`
	Automatic    bool        `json:"automatic"`
	Restoring    bool        `json:"restoring,omitempty"`
	CreatedAt    int64       `json:"createdAt"`
}

type deliveryJob struct {
	deliveryView
	registering  chan struct{}
	pendingClaim string // in memory only, until the invitation's first socket
	cancel       context.CancelFunc
	drain        *time.Timer
	retry        *deliveryRequest
	retryUntil   time.Time
	sendStart    time.Time
	lastSent     time.Time
	sendBase     int64
}

// Estimate throughput at observation time. A fast write into the socket
// buffer at the beginning of a transfer is not a sustained transfer rate.
func (d *deliveryJob) snapshot(now time.Time) deliveryView {
	v := d.deliveryView
	elapsed := now.Sub(d.sendStart)
	if d.State == uploading && elapsed >= 500*time.Millisecond && now.Sub(d.lastSent) < 3*time.Second && d.Sent > d.sendBase {
		v.BytesPerSec = int64(float64(d.Sent-d.sendBase) / elapsed.Seconds())
	}
	return v
}

func (d *deliveryJob) created() time.Time { return time.UnixMilli(d.CreatedAt) }

type roomClaim struct {
	roomAddress
	token  string
	member string
}

type deliveryQueue struct {
	jobs     []*deliveryJob
	claims   []roomClaim
	manualMu sync.Mutex
	manual   map[ingestTarget]*manualPool
}

func (q *deliveryQueue) rememberClaim(room roomAddress, token string) {
	q.claims = append(q.claims, roomClaim{roomAddress: room, token: token})
	if len(q.claims) > stageIndexLimit {
		q.claims = slices.Delete(q.claims, 0, len(q.claims)-stageIndexLimit)
	}
}

func (a *stagingArea) assignClaim(room roomAddress, token, member string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for i, c := range a.deliveries.claims {
		if c.roomAddress == room && c.token == token && c.member == "" {
			a.deliveries.claims[i].member = member
			for _, job := range a.deliveries.jobs {
				if job.roomAddress == room && job.Automatic && TokensEqual(job.pendingClaim, token) {
					job.Member, job.InvitationID, job.pendingClaim = member, "", ""
					if job.State == uploadComplete {
						_ = a.persist(job.ID, ".sent", job.deliveryView)
					}
				}
			}
			return
		}
	}
}
func (a *stagingArea) claims(room roomAddress) []string { return a.claimsFor(room, "") }
func (a *stagingArea) claimsFor(room roomAddress, member string) []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	tokens := make([]string, 0)
	for i := len(a.deliveries.claims) - 1; i >= 0 && len(tokens) < 128; i-- {
		if c := a.deliveries.claims[i]; c.roomAddress == room && c.member == member {
			tokens = append(tokens, c.token)
		}
	}
	return tokens
}

func (a *stagingArea) roomClosed(room roomAddress) {
	a.server.viewers.roomClosed(room)
	if b := a.server.binding; b != nil {
		b.roomClosed(room)
	}
	a.mu.Lock()
	a.deliveries.claims = slices.DeleteFunc(a.deliveries.claims, func(c roomClaim) bool { return c.roomAddress == room })
	for _, j := range a.deliveries.jobs {
		if j.roomAddress == room {
			j.retry = nil
			if j.cancel == nil || j.drain != nil {
				continue
			}
			if j.Automatic {
				j.cancel()
				continue
			}
			// A closed room can still accept chunks for a manual clip it
			// registered before exit, even if that response is in flight.
			// The server enforces the remaining lease. Bound offline retries
			// locally too, without extending the deadline on repeated notices.
			j.drain = time.AfterFunc(ingestLease, j.cancel)
		}
	}
	for _, e := range a.entries {
		if e.rooms[room] {
			delete(e.rooms, room)
			if len(e.rooms) == 0 {
				e.lastUse = time.Time{}
				e.expired = true
			}
		}
	}
	a.mu.Unlock()
	a.sweep(time.Now(), false)
}

// Keep credentials only for live transfers and a short, explicit manual retry.
// A batch can contain 128 selections, but shares a single non-viewer session.
type manualPool struct {
	*ingestSession
	refs int
	done chan struct{}
}

func (a *stagingArea) manualSession(ctx context.Context, t ingestTarget) (*manualPool, error) {
	q := &a.deliveries
	q.manualMu.Lock()
	defer q.manualMu.Unlock()
	if p := q.manual[t]; p != nil {
		p.refs++
		return p, nil
	}
	if q.manual == nil {
		q.manual = make(map[ingestTarget]*manualPool)
	}
	if len(q.manual) >= 128 {
		return nil, errStageBusy
	}
	s, err := a.joinTarget(ctx, t, true)
	if err != nil {
		return nil, err
	}
	p := &manualPool{ingestSession: s, refs: 1, done: make(chan struct{})}
	a.mu.Lock()
	if a.ctx.Err() != nil {
		a.mu.Unlock()
		return nil, errStageUnavailable
	}
	a.wg.Add(1)
	a.mu.Unlock()
	q.manual[t] = p
	go func() {
		defer a.wg.Done()
		defer func() {
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			_ = s.leave(ctx)
		}()
		timer := time.NewTicker(15 * time.Second)
		defer timer.Stop()
		pulses := timer.C
		for {
			select {
			case <-p.done:
				return
			case <-a.ctx.Done():
				return
			case <-pulses:
				if errors.Is(s.pulse(a.ctx), errUploadGone) {
					// An explicit viewer exit ends renewal. The server still
					// accepts chunks registered before exit until lease expiry.
					// Leave only after those transfers have actually drained.
					timer.Stop()
					pulses = nil
				}
			}
		}
	}()
	return p, nil
}

func (a *stagingArea) releaseManual(t ingestTarget) {
	q := &a.deliveries
	q.manualMu.Lock()
	defer q.manualMu.Unlock()
	p := q.manual[t]
	p.refs--
	if p.refs == 0 {
		delete(q.manual, t)
		close(p.done)
	}
}

func (a *stagingArea) delivery(id string) (deliveryView, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, job := range a.deliveries.jobs {
		if job.ID == id {
			return job.snapshot(time.Now()), true
		}
	}
	return deliveryView{}, false
}

func (a *stagingArea) list(recordingID string) ([]deliveryView, []stageArtifact) {
	a.mu.Lock()
	jobs := make([]deliveryView, 0)
	saved := make([]stageArtifact, 0)
	for _, job := range a.deliveries.jobs {
		if recordingID == "" || job.RecordingID == recordingID {
			jobs = append(jobs, job.snapshot(time.Now()))
		}
	}
	var entries []*stageEntry
	for _, e := range a.entries {
		if e.Saved && (recordingID == "" || e.RecordingID == recordingID) {
			entries = append(entries, e)
		}
	}
	a.mu.Unlock()
	for _, e := range entries {
		if f, err := a.file(e); err == nil {
			f.Close()
			saved = append(saved, e.stageArtifact)
		}
	}
	return jobs, saved
}

func (t ingestTarget) invitationID() string {
	if t.member != "" || t.Control == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(t.Control))
	return hex.EncodeToString(sum[:])
}

func (j deliveryView) sameAuthor(t ingestTarget) bool {
	return j.Member == t.member && j.InvitationID == t.invitationID()
}

func (a *stagingArea) action(ctx context.Context, id, action, origin, control string) (deliveryView, error) {
	view, found := a.delivery(id)
	if !found {
		return deliveryView{}, errWriteNotFound
	}
	actor := ingestTarget{Control: control}
	if view.Member != "" {
		seat, ok := a.server.viewerByControl(ctx, origin, control)
		if !ok || seat.roomAddress != view.roomAddress || seat.Member != view.Member {
			return deliveryView{}, errScopeReadOnly
		}
		actor = ingestTarget{member: seat.Member, MemberToken: seat.token, Name: seat.Name, Origin: seat.Origin, RoomID: seat.RoomID, BasePath: seat.BasePath, Control: control}
	}
	if !validControl(control) || !view.sameAuthor(actor) {
		return deliveryView{}, errScopeReadOnly
	}

	a.mu.Lock()
	for _, j := range a.deliveries.jobs {
		if j.ID != id {
			continue
		}
		if j.Automatic {
			a.mu.Unlock()
			return deliveryView{}, errScopeReadOnly
		}
		if action == "cancel" {
			if j.cancel != nil {
				j.cancel()
			}
			view := j.deliveryView
			a.mu.Unlock()
			return view, nil
		}
		if action == "retry" && j.retry != nil && time.Now().Before(j.retryUntil) {
			req := *j.retry
			if actor.member != "" {
				req.ingestTarget = actor
			}
			a.mu.Unlock()
			// Revoked operation IDs are tombstoned on the server.
			next, err := randomWriteID()
			if err != nil {
				return deliveryView{}, err
			}
			req.OperationID = next
			return a.manualDelivery(ctx, req)
		}
		a.mu.Unlock()
		return deliveryView{}, errStageBusy
	}
	a.mu.Unlock()
	return deliveryView{}, errWriteNotFound
}

func (a *stagingArea) enqueue(ctx context.Context, session *ingestSession, artifactID, operationID string, bytesPerSec int64, authorized func() bool) (deliveryView, error) {
	if session == nil || session.area != a || authorized == nil || !authorized() {
		return deliveryView{}, errStageUnavailable
	}
	target := session.manualTarget
	if b := a.server.binding; b != nil {
		b.mu.Lock()
		target.member = session.owner
		b.mu.Unlock()
	}
	req := deliveryRequest{ingestTarget: target, ArtifactID: artifactID, OperationID: operationID, BytesPerSec: bytesPerSec}
	return a.submit(ctx, session, req, authorized)
}

func (a *stagingArea) manualDelivery(ctx context.Context, req deliveryRequest) (deliveryView, error) {
	if req.Pass == "" && req.MemberToken == "" && a.boundTarget != nil {
		// Resolve the identity shown at confirmation, even when a later cut
		// finishes after the user has rejoined this same room as someone else.
		target, ok := a.boundTarget(req.address(), req.BindingGeneration)
		if !ok || target.address() != req.address() || !TokensEqual(req.Control, target.Control) {
			return deliveryView{}, errUploadGone
		}
		req.ingestTarget = target
	}
	if !req.ingestTarget.valid(a.server.cfg.ExtraOrigins) {
		return deliveryView{}, errUploadRejected
	}
	return a.submit(ctx, nil, req, nil)
}

func (a *stagingArea) checkSubmission(req deliveryRequest, e *stageEntry) (deliveryView, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.checkSubmissionLocked(req, e)
}

func (a *stagingArea) checkSubmissionLocked(req deliveryRequest, e *stageEntry) (deliveryView, error) {
	active := 0
	canRestore := false
	for _, j := range a.deliveries.jobs {
		if !j.State.terminal() {
			active++
		}
		if j.roomAddress != req.address() || !j.sameAuthor(req.ingestTarget) {
			continue
		}
		if j.OperationID == req.OperationID {
			if j.ArtifactID != e.ID || j.Restoring != (req.RestoreClipID != "") {
				return deliveryView{}, errStageBusy
			}
			return j.snapshot(time.Now()), nil
		}
	}
	for _, j := range a.deliveries.jobs {
		if j.roomAddress != req.address() || !j.sameAuthor(req.ingestTarget) || j.stageKey != e.stageKey {
			continue
		}
		if j.State == uploadComplete && j.ClipID == req.RestoreClipID && j.Fingerprint == e.Fingerprint {
			canRestore = true
		}
		if !j.State.terminal() || j.State == uploadComplete && req.RestoreClipID == "" {
			return j.snapshot(time.Now()), nil
		}
	}
	if active >= 128 {
		return deliveryView{}, errStageBusy
	}
	if req.RestoreClipID != "" && !canRestore {
		return deliveryView{}, errUploadRejected
	}
	return deliveryView{}, nil
}

func (a *stagingArea) forgetReceipt(receipt deliveryView) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.deliveries.jobs = slices.DeleteFunc(a.deliveries.jobs, func(job *deliveryJob) bool {
		if job.State != uploadComplete || job.roomAddress != receipt.roomAddress || job.ClipID != receipt.ClipID {
			return false
		}
		if a.available() {
			_ = os.Remove(a.path(job.ID, ".sent"))
		}
		return true
	})
}

func (a *stagingArea) trimJobsLocked(now time.Time) {
	for _, j := range a.deliveries.jobs {
		if j.retry != nil && !now.Before(j.retryUntil) {
			j.retry = nil
		}
	}
	for len(a.deliveries.jobs) >= stageIndexLimit {
		i := slices.IndexFunc(a.deliveries.jobs, func(j *deliveryJob) bool { return j.State.terminal() && j.retry == nil })
		if i < 0 {
			break
		}
		old := a.deliveries.jobs[i]
		if old.State == uploadComplete && a.available() {
			_ = os.Remove(a.path(old.ID, ".sent"))
		}
		a.deliveries.jobs = slices.Delete(a.deliveries.jobs, i, i+1)
	}
}

func (a *stagingArea) submit(ctx context.Context, session *ingestSession, req deliveryRequest, authorized func() bool) (deliveryView, error) {
	if !uploadIDPattern.MatchString(req.OperationID) || req.BytesPerSec < 0 || !req.address().valid(a.server.cfg.ExtraOrigins) ||
		req.RestoreClipID != "" && !uploadIDPattern.MatchString(req.RestoreClipID) {
		return deliveryView{}, errUploadRejected
	}
	e, err := a.acquire(req.ArtifactID)
	if err != nil {
		return deliveryView{}, err
	}
	accepted := false
	defer func() {
		if !accepted {
			a.release(e)
		}
	}()
	if e.Size > maxUploadSize {
		return deliveryView{}, errUploadQuota
	}
	meta := uploadRequest{uploadMeta: uploadMeta{Size: e.Size}, BytesPerSec: req.BytesPerSec}
	if !meta.rateFitsDeadline() {
		return deliveryView{}, errUploadRejected
	}
	previous, err := a.checkSubmission(req, e)
	if err != nil || previous.ID != "" && (previous.State != uploadComplete || previous.OperationID == req.OperationID) {
		return previous, err
	}
	if session == nil {
		pool, err := a.manualSession(ctx, req.ingestTarget)
		if err != nil {
			return deliveryView{}, err
		}
		defer func() {
			if !accepted {
				a.releaseManual(req.ingestTarget)
			}
		}()
		session = pool.ingestSession
	}
	// A completed receipt outlives the room listing. A new user action must
	// confirm that the original clip is still there before reporting success.
	if previous.ID != "" {
		err := session.verifyReceipt(ctx, previous)
		if err == nil {
			return previous, nil
		}
		if !errors.Is(err, errReceiptMissing) {
			return deliveryView{}, err
		}
		a.forgetReceipt(previous)
	}
	hashes, err := a.verify(ctx, e)
	if err != nil {
		return deliveryView{}, err
	}
	if ctx.Err() != nil || authorized != nil && !authorized() || !a.current(e.stageKey) {
		return deliveryView{}, errStageUnavailable
	}
	id, err := randomWriteID()
	if err != nil {
		return deliveryView{}, err
	}

	// The final duplicate check and job publication share the same lock.
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.ctx.Err() != nil {
		return deliveryView{}, errStageUnavailable
	}
	// An anonymous automatic transfer may have acquired its verified
	// author while the artifact was checked. Serialize with assignClaim.
	pendingClaim := ""
	if authorized != nil && req.member == "" {
		pendingClaim = session.claim
		for _, claim := range a.deliveries.claims {
			if claim.roomAddress == session.roomAddress && claim.member != "" && TokensEqual(claim.token, pendingClaim) {
				req.member, pendingClaim = claim.member, ""
				break
			}
		}
	}
	if view, err := a.checkSubmissionLocked(req, e); err != nil || view.ID != "" {
		return view, err
	}
	a.trimJobsLocked(time.Now())
	if len(a.deliveries.jobs) >= stageIndexLimit {
		return deliveryView{}, errStageBusy
	}
	jobCtx, cancel := context.WithCancel(a.ctx)
	if !session.start(id, cancel) {
		cancel()
		return deliveryView{}, errUploadGone
	}
	var stop func() bool
	if authorized != nil {
		stop = context.AfterFunc(ctx, cancel)
	}
	view := deliveryView{stageKey: e.stageKey, roomAddress: session.roomAddress, Member: req.member, InvitationID: req.invitationID(), ID: id, OperationID: req.OperationID, ArtifactID: e.ID,
		ActualRange: e.ActualRange, Fingerprint: e.Fingerprint, Size: e.Size, State: preparing, CreatedAt: time.Now().UnixMilli(),
		Automatic: authorized != nil, Restoring: req.RestoreClipID != ""}
	job := &deliveryJob{deliveryView: view, pendingClaim: pendingClaim, cancel: cancel}
	// Only registration determines the number in the room. Chunks for
	// earlier clips keep flowing while the next clip registers.
	var pending []<-chan struct{}
	if !job.Restoring {
		job.registering = make(chan struct{})
		for _, prior := range a.deliveries.jobs {
			if prior.registering != nil && prior.RecordingID == job.RecordingID &&
				prior.roomAddress == job.roomAddress && prior.sameAuthor(req.ingestTarget) {
				pending = append(pending, prior.registering)
			}
		}
	}
	a.deliveries.jobs = append(a.deliveries.jobs, job)
	if e.rooms == nil {
		e.rooms = make(map[roomAddress]bool)
	}
	e.rooms[session.roomAddress] = true
	accepted = true
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		defer a.release(e)
		defer cancel()
		if stop != nil {
			defer stop()
		} else {
			defer a.releaseManual(req.ingestTarget)
		}
		defer session.finish(id)
		tx := deliveryTransfer{area: a, session: session, job: job, entry: e, request: req, ctx: jobCtx, authorized: authorized}
		tx.run(hashes, pending)
	}()
	return view, nil
}
