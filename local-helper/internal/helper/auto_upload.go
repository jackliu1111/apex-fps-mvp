package helper

import (
	"net/http"
	"sync"
	"time"
)

// An input either pins one concrete lease before analysis or remains manual.
// A live stop and a new file imported under this lease are separate evidence.
func (b *autoBinding) plan(in offlineInput) *autoCut {
	if b == nil || in.ctx == nil || in.ctx.Err() != nil || in.ModTimeMs <= 0 || in.ModTimeMs > in.CompletedAt || in.CompletedAt > time.Now().UnixMilli() {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	l := b.current
	if l == nil || l.session == nil || l.ctx.Err() != nil || in.WatchRevision != l.revision {
		return nil
	}
	stop := in.StoppedAtMs == in.ModTimeMs && in.StoppedAtMs > l.startedMs
	copied := in.importAttempt != "" && in.importAttempt == l.attempt && in.CompletedAt > l.startedMs
	if !stop && !copied {
		return nil
	}
	return &autoCut{lease: l, queue: b.queue, input: in, done: make(chan struct{})}
}

type autoCut struct {
	lease *autoLease
	queue *offlineQueue
	input offlineInput
	done  chan struct{}

	mu       sync.Mutex
	summary  *analysisSummary
	next     int
	finished bool
}

func (a *autoCut) authorized() bool {
	return a.lease.ctx.Err() == nil && a.input.Valid() && a.lease.ctx.Err() == nil
}

func (a *autoCut) canWrite() bool {
	a.mu.Lock()
	active := a.summary != nil && !a.finished
	a.mu.Unlock()
	return active && a.authorized()
}

func (a *autoCut) begin(summary *analysisSummary) bool {
	if a == nil || len(summary.RoomCandidates) == 0 || !a.authorized() {
		return false
	}
	if !a.queue.publishAnalysis(a.input, summary.result()) || !a.authorized() {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.summary = summary
	a.progress(0)
	return true
}

func (a *autoCut) progress(percent int) {
	l := a.lease
	l.mu.Lock()
	defer l.mu.Unlock()
	l.cutting = autoProgress{RecordingID: a.input.ID, Stage: "cutting", Index: a.next + 1, Count: len(a.summary.RoomCandidates), Percent: percent}
}

func (a *autoCut) finish(problem string) {
	a.lease.mu.Lock()
	a.lease.cutting = autoProgress{}
	if problem != "" {
		a.lease.cutting = autoProgress{RecordingID: a.input.ID, Stage: "failed", Error: problem}
	}
	a.lease.mu.Unlock()
	a.finished = true
	close(a.done)
}

// The worker never chooses a target, a source version or an interval. It can
// report progress and submit one verified artifact per room-cut-v3 candidate.
func (a *autoCut) clip(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Index      *int   `json:"index"`
		Percent    *int   `json:"percent"`
		ArtifactID string `json:"artifactId"`
		Failed     bool   `json:"failed"`
	}
	if !decodeUpload(w, r, &body) || body.Index == nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.summary == nil || a.finished || *body.Index != a.next || !a.authorized() {
		w.WriteHeader(http.StatusConflict)
		return
	}
	switch {
	case body.Failed:
		a.finish("未能准备片段，请在选片工作区重试")
	case body.Percent != nil && body.ArtifactID == "" && *body.Percent >= 0 && *body.Percent <= 100:
		a.progress(*body.Percent)
	case body.Percent == nil && stageID.MatchString(body.ArtifactID):
		if err := a.submit(body.ArtifactID); err != nil {
			a.finish(deliveryReason(err))
			stageError(w, err)
			return
		}
		a.next++
		if a.next == len(a.summary.RoomCandidates) {
			a.finish("")
		} else {
			a.progress(0)
		}
	default:
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *autoCut) submit(id string) error {
	l := a.lease
	area := l.session.area
	e, err := area.acquire(id)
	if err != nil {
		return err
	}
	defer area.release(e)
	clip := a.summary.RoomCandidates[a.next]
	key := stageKey{RecordingID: a.input.ID, WatchRevision: a.input.WatchRevision, TrackIndex: a.summary.OutputTrack,
		RequestedRange: stageRange{clip.Start, clip.End}, ExportMode: "auto"}
	if !key.matches(e.stageKey) {
		return errUploadRejected
	}
	operation, err := randomWriteID()
	if err != nil {
		return err
	}
	// The lease, independent of the short-lived analysis process, owns the
	// network job. Every registration, retry and chunk rechecks authorized.
	job, err := area.enqueue(l.ctx, l.session, id, operation, 0, a.authorized)
	if err != nil {
		return err
	}
	if job.Automatic && !job.State.terminal() {
		l.progress() // Bound the in-memory list even when no UI polls status.
		l.mu.Lock()
		l.pending = append(l.pending, autoDelivery{job.ID, a.next + 1, len(a.summary.RoomCandidates)})
		l.mu.Unlock()
	}
	return nil
}

func (j *offlineSession) waitForCuts(exit <-chan struct{}, timer *time.Timer) {
	a := j.auto
	if a == nil || a.summary == nil {
		return
	}
	for {
		timer.Reset(10 * time.Minute)
		select {
		case <-j.activity:
			continue
		case <-j.ctx.Done():
		case <-a.lease.ctx.Done():
		case <-a.done:
			return
		case <-exit:
		case <-timer.C:
		}
		a.mu.Lock()
		if !a.finished {
			a.finish("未能准备片段，请在选片工作区重试")
		}
		a.mu.Unlock()
		return
	}
}
