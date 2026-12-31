package helper

import (
	"context"
	"net/http"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

type uploadState string

const (
	preparing       uploadState = "preparing"
	uploading       uploadState = "uploading"
	uploadPaused    uploadState = "paused"
	retrying        uploadState = "retrying"
	uploadComplete  uploadState = "complete"
	uploadCancelled uploadState = "cancelled"
	uploadFailed    uploadState = "failed"

	uploadExpired     = "复盘房、片段或上传授权已失效，请回到房间确认"
	uploadFileChanged = "已保存成片或授权目录已变更，请在网页重新选择"
	uploadDiskError   = "本机无法保存上传任务，请检查磁盘空间和写入权限"
	uploadRejected    = "房间未接受这次交接，请回到网页继续上传"
	uploadOffline     = "暂时无法连接复盘房，助手会自动重试"
	uploadRoomFull    = "房间中转空间不足，请稍后在网页重新交接"
)

type uploadRecord struct {
	uploadRequest
	ID, Origin, Root string
	State            uploadState
	Sent             int64
	Problem          string
}

func (state uploadState) terminal() bool {
	return state == uploadComplete || state == uploadCancelled || state == uploadFailed
}

func (r uploadRecord) valid() bool {
	if !uploadIDPattern.MatchString(r.ID) || !validUploadOrigin(r.Origin, nil) || !filepath.IsAbs(r.Root) ||
		!r.uploadRequest.valid() || !r.rateFitsDeadline() || r.Sent < 0 || r.Sent > r.Size {
		return false
	}
	if !uploadTicketPattern.MatchString(r.Ticket) && !(r.Ticket == "" && r.State.terminal()) {
		return false
	}
	switch r.Problem {
	case "", uploadExpired, uploadFileChanged, uploadDiskError, uploadRejected, uploadOffline, uploadRoomFull:
	default:
		return false
	}
	switch r.State {
	case uploadComplete:
		return r.Ticket == "" && r.Sent == r.Size
	case preparing, uploading, uploadPaused, retrying, uploadCancelled, uploadFailed:
		return true
	default:
		return false
	}
}

func (r uploadRecord) view() uploadView {
	return uploadView{uploadMeta: r.uploadMeta, ID: r.ID, Sent: r.Sent, State: r.State, Error: r.Problem, ExpiresAt: r.ExpiresAt}
}

type uploadTask struct {
	uploadRecord
	interrupt context.CancelFunc
}

type uploadQueue struct {
	scopes      *ScopeStore
	store       *uploadStore
	client      *http.Client
	ctx         context.Context
	stop        context.CancelFunc
	check, send chan struct{}
	mu          sync.Mutex
	tasks       []*uploadTask
	wg          sync.WaitGroup
}

func newUploadQueue(scopes *ScopeStore, replace func(string, string) error) *uploadQueue {
	store, err := openUploadStore(scopes.configPath, replace)
	if err != nil {
		return nil
	}
	records, err := store.load()
	if err != nil {
		store.lock.Close()
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	q := &uploadQueue{
		scopes: scopes, store: store, client: uploadHTTPClient(),
		ctx: ctx, stop: cancel,
		check: make(chan struct{}, 1), send: make(chan struct{}, 1),
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	for _, rec := range records {
		if !rec.State.terminal() {
			rec.State, rec.Problem = preparing, ""
		}
		q.start(rec)
	}
	return q
}

func (q *uploadQueue) start(rec uploadRecord) {
	t := &uploadTask{uploadRecord: rec}
	q.tasks = append(q.tasks, t)
	if rec.Ticket != "" {
		q.wg.Add(1)
		go q.run(t)
	}
}

func (q *uploadQueue) close() {
	q.mu.Lock()
	if q.ctx.Err() != nil {
		q.mu.Unlock()
		return
	}
	q.stop()
	q.mu.Unlock()
	q.wg.Wait()
	q.client.CloseIdleConnections()
	q.store.lock.Close()
}

func (q *uploadQueue) list(origin string) []uploadView {
	q.mu.Lock()
	defer q.mu.Unlock()
	jobs := make([]uploadView, 0, len(q.tasks))
	for _, t := range q.tasks {
		if origin == "" || t.Origin == origin {
			jobs = append(jobs, t.view())
		}
	}
	return jobs
}

func (q *uploadQueue) enqueue(origin string, req uploadRequest) (uploadView, int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	retainSince := time.Now().Add(-24 * time.Hour).UnixMilli()
	q.tasks = slices.DeleteFunc(q.tasks, func(t *uploadTask) bool {
		if t.Ticket != "" || t.ExpiresAt > retainSince {
			return false
		}
		q.store.discard(t.ID)
		return true
	})
	active := 0
	conflict := false
	for _, t := range q.tasks {
		if t.Ticket != "" {
			active++
		}
		if t.Origin != origin || t.Room != req.Room || t.Clip != req.Clip {
			continue
		}
		if t.OperationID == req.OperationID {
			if t.uploadMeta != req.uploadMeta || t.Fingerprint != req.Fingerprint || t.BasePath != req.BasePath || t.FileToken != req.FileToken {
				return uploadView{}, http.StatusConflict
			}
			return t.view(), http.StatusOK
		}
		conflict = conflict || !t.State.terminal()
	}
	if conflict {
		return uploadView{}, http.StatusConflict
	}
	if active >= 128 {
		return uploadView{}, http.StatusTooManyRequests
	}
	if time.Now().UnixMilli() >= req.ExpiresAt {
		return uploadView{}, http.StatusGone
	}
	root, err := q.scopes.Get(ScopeRoomAutoCut)
	if err != nil {
		return uploadView{}, http.StatusForbidden
	}
	rec := uploadRecord{uploadRequest: req, Origin: origin, Root: root, State: preparing}
	f, err := q.openFile(rec)
	if err != nil {
		return uploadView{}, http.StatusForbidden
	}
	f.Close()
	rec.ID, err = randomWriteID()
	if err != nil || q.ctx.Err() != nil {
		return uploadView{}, http.StatusServiceUnavailable
	}
	if err = q.store.save(rec); err != nil {
		q.store.discard(rec.ID)
		return uploadView{}, http.StatusInsufficientStorage
	}
	q.start(rec)
	return rec.view(), http.StatusAccepted
}

func (q *uploadQueue) persist(t *uploadTask, next uploadRecord) bool {
	t.uploadRecord = next
	if err := q.store.save(next); err != nil {
		q.store.discard(next.ID)
		t.State, t.Problem = uploadFailed, uploadDiskError
		return false
	}
	return true
}

func (q *uploadQueue) action(origin, id, action string) (uploadView, int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.ctx.Err() != nil {
		return uploadView{}, http.StatusServiceUnavailable
	}
	if action != "pause" && action != "resume" && action != "cancel" {
		return uploadView{}, http.StatusBadRequest
	}
	for _, t := range q.tasks {
		if t.ID != id || (origin != "" && origin != t.Origin) {
			continue
		}
		if t.State.terminal() {
			return t.view(), http.StatusOK
		}
		next := t.uploadRecord
		next.Problem = ""
		switch action {
		case "pause", "resume":
			next.Paused = action == "pause"
			if next.State != preparing {
				next.State = uploading
				if next.Paused {
					next.State = uploadPaused
				}
			}
		case "cancel":
			next.State = uploadCancelled
		}
		if t.interrupt != nil {
			t.interrupt()
		}
		if !q.persist(t, next) {
			return uploadView{}, http.StatusInsufficientStorage
		}
		return t.view(), http.StatusOK
	}
	return uploadView{}, http.StatusNotFound
}

func (q *uploadQueue) scopeChanged(root string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for _, t := range q.tasks {
		if t.Root == root || t.State.terminal() {
			continue
		}
		if t.interrupt != nil {
			t.interrupt()
		}
		next := t.uploadRecord
		next.State, next.Problem = uploadFailed, uploadFileChanged
		q.persist(t, next)
	}
}

func (q *uploadQueue) run(t *uploadTask) {
	defer q.wg.Done()
	var hashes []string
	backoff := time.Second
	for {
		q.mu.Lock()
		if q.ctx.Err() != nil || t.Ticket == "" {
			q.mu.Unlock()
			return
		}
		rec := t.uploadRecord
		deadline := time.UnixMilli(rec.ExpiresAt)
		if !deadline.After(time.Now()) {
			if !rec.State.terminal() {
				rec.State, rec.Problem = uploadFailed, uploadExpired
			}
			rec.Ticket = ""
			q.persist(t, rec)
			q.mu.Unlock()
			return
		}
		ctx, cancel := context.WithDeadline(q.ctx, deadline)
		t.interrupt = cancel
		q.mu.Unlock()

		next, delay := q.advance(ctx, rec, &hashes)
		q.mu.Lock()
		if ctx.Err() == nil {
			if next.Problem == uploadOffline || (rec.State.terminal() && next.Ticket != "") {
				delay = backoff
				backoff = min(30*time.Second, backoff*2)
			} else {
				backoff = time.Second
			}
			if next.State != rec.State || next.Ticket != rec.Ticket {
				if !q.persist(t, next) {
					delay = 0
				}
			} else {
				t.uploadRecord = next
			}
		}
		q.mu.Unlock()
		if delay > 0 {
			select {
			case <-ctx.Done():
			case <-time.After(delay):
			}
		}
		cancel()
	}
}

func (q *uploadQueue) advance(ctx context.Context, rec uploadRecord, hashes *[]string) (uploadRecord, time.Duration) {
	if rec.State.terminal() {
		if q.revoke(ctx, rec) {
			rec.Ticket = ""
		}
		return rec, 0
	}
	if *hashes != nil && (rec.State == preparing || rec.Paused) {
		f, err := q.openFile(rec)
		if err != nil {
			return rec.afterError(errUploadSource)
		}
		f.Close()
	}
	if *hashes == nil {
		var err error
		if *hashes, err = q.checkFile(ctx, rec); err != nil {
			rec.State, rec.Problem = uploadFailed, uploadFileChanged
			return rec, 0
		}
	}
	status, err := q.status(ctx, rec, *hashes)
	if err != nil {
		return rec.afterError(err)
	}
	rec.ExpiresAt = min(rec.ExpiresAt, status.ExpiresAt)
	rec.Problem = ""
	rec.Sent = 0
	for i, ready := range status.Ready {
		if ready {
			rec.Sent += min(uploadChunkSize, rec.Size-int64(i)*uploadChunkSize)
		}
	}
	if rec.Sent == rec.Size {
		rec.State, rec.Ticket = uploadComplete, ""
		return rec, 0
	}
	claimed := rec.State != preparing
	rec.State = uploading
	if rec.Paused {
		rec.State = uploadPaused
	}
	if !claimed {
		return rec, 0
	}
	if rec.Paused {
		return rec, 10 * time.Second
	}
	if !status.CanUpload {
		return rec, time.Second
	}
	index := slices.Index(status.Ready, false)
	if err := q.sendChunk(ctx, rec, index, (*hashes)[index]); err != nil {
		return rec.afterError(err)
	}
	rec.Sent += min(uploadChunkSize, rec.Size-int64(index)*uploadChunkSize)
	return rec, 0
}

func (r uploadRecord) afterError(err error) (uploadRecord, time.Duration) {
	switch err {
	case errUploadGone:
		r.State, r.Problem, r.Ticket = uploadFailed, uploadExpired, ""
	case errUploadRejected:
		r.State, r.Problem = uploadFailed, uploadRejected
	case errUploadQuota:
		r.State, r.Problem = uploadFailed, uploadRoomFull
	case errUploadSource:
		r.State, r.Problem = uploadFailed, uploadFileChanged
	case errUploadWaiting:
		return r, time.Second
	default:
		if r.State == uploading {
			r.State = retrying
		}
		r.Problem = uploadOffline
	}
	return r, 0
}
