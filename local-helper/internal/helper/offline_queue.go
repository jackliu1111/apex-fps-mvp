package helper

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

type offlineInput struct {
	ID, Origin, Root string
	FileEntry
	CompletedAt              int64
	WatchRevision            uint64
	RootID, SourceID, Sample string
	StoppedAtMs              int64
	importAttempt            string
	scopes                   *ScopeStore
	ctx                      context.Context
}

type offlineResult struct {
	Status    string
	Count     int
	RoomCount int
	Duration  float64
}

type offlineWorker func(context.Context, offlineInput, func(stage string, percent int)) (offlineResult, error)

type offlineStatus struct {
	Enabled       bool         `json:"enabled"`
	Paused        bool         `json:"paused"`
	StopPending   bool         `json:"stopPending,omitempty"`
	Locked        bool         `json:"locked,omitempty"`
	WatchRevision uint64       `json:"watchRevision"`
	Folder        string       `json:"folder,omitempty"`
	Error         string       `json:"error,omitempty"`
	Jobs          []offlineJob `json:"jobs"`
}

type offlineJob struct {
	ID          string         `json:"id"`
	Name        string         `json:"name"`
	Size        int64          `json:"size"`
	ModTimeMs   int64          `json:"modTimeMs"`
	CompletedAt int64          `json:"completedAt"`
	Status      string         `json:"status"`
	Percent     int            `json:"percent"`
	Count       int            `json:"count"`
	RoomCount   int            `json:"roomCount"`
	Duration    float64        `json:"duration,omitempty"`
	Error       string         `json:"error,omitempty"`
	ErrorCode   offlineFailure `json:"errorCode,omitempty"`
}

type offlineFailure string

const (
	errNoBrowser           offlineFailure = "browser_unavailable"
	errBrowserProfile      offlineFailure = "browser_profile_failed"
	errBrowserStart        offlineFailure = "browser_start_failed"
	errBrowserStartTimeout offlineFailure = "browser_start_timeout"
	errAnalysisStart       offlineFailure = "analysis_start_failed"
	errAnalysisExit        offlineFailure = "analysis_exited"
	errAnalysisTimeout     offlineFailure = "analysis_unresponsive"
	errInvalidRecording    offlineFailure = "recording_invalid"
	errAnalysisFailed      offlineFailure = "analysis_failed"
)

var offlineMessages = map[offlineFailure]string{
	errNoBrowser:           "未找到浏览器，请安装 Chrome 或 Edge 后重试",
	errBrowserProfile:      "无法创建后台浏览器的临时目录，请检查磁盘空间和写入权限后重试",
	errBrowserStart:        "后台浏览器启动失败，请确认 Chrome 或 Edge 能正常打开后重试",
	errBrowserStartTimeout: "后台分析启动超时，请确认 Chrome 或 Edge 能正常打开后重试",
	errAnalysisStart:       "无法启动本机分析服务，请重启桌面助手后重试",
	errAnalysisExit:        "后台浏览器已退出，请重试",
	errAnalysisTimeout:     "后台分析长时间未响应，请重启桌面助手后重试",
	errInvalidRecording:    "无法读取原录像，请确认文件完整、可播放后重试",
	errAnalysisFailed:      "后台分析未完成，请重试",
}

func (f offlineFailure) Error() string { return offlineMessages[f] }

type offlineRecord struct {
	offlineJob
	Path, SourceID, Sample string
	stoppedAtMs, changedAt int64
	importAttempt          string
	ctx                    context.Context
	cancel                 context.CancelFunc
}

func (r *offlineRecord) entry() FileEntry {
	return FileEntry{Name: r.Name, Token: EncodeRelPathToken(r.Path), RelPath: r.Path, Size: r.Size, ModTimeMs: r.ModTimeMs, Ready: true}
}

func (q *offlineQueue) inputLocked(r *offlineRecord) offlineInput {
	if q.ctx != nil && (r.ctx == nil || r.ctx.Err() != nil) {
		r.ctx, r.cancel = context.WithCancel(q.ctx)
	}
	return offlineInput{
		ID: r.ID, Root: q.state.Root, FileEntry: r.entry(), CompletedAt: r.CompletedAt,
		WatchRevision: q.state.Revision, RootID: q.state.RootID, SourceID: r.SourceID, Sample: r.Sample,
		StoppedAtMs: r.stoppedAtMs, importAttempt: r.importAttempt, scopes: q.scopes, ctx: r.ctx,
	}
}

type offlineState struct {
	watchGrant
	Enabled, Paused bool
	Root            string
	Grant, GrantID  string
	Seen            map[string]bool
	Jobs            []*offlineRecord
}

type offlineQueue struct {
	mu                sync.Mutex
	wg                sync.WaitGroup
	scopes            *ScopeStore
	broker            *watchBroker
	run               offlineWorker
	origins           []string
	path              string
	checkpoint        offlineCheckpoint
	damagedCheckpoint bool
	diskEnabled       bool
	grant             *os.File
	state             offlineState
	problem           string
	ctx               context.Context
	cancel            context.CancelFunc
	wake              chan struct{}
	changed           chan struct{}
	scan              chan struct{}
	liveFromMs        int64
	importAttempt     string
	closed            bool
}

var (
	errOfflineOrigin      = errors.New("请从已配对的网站访问录像")
	errOfflineDirectory   = errors.New("录像监听目录已改变或不可用，请重新选择")
	errOfflineStorage     = errors.New("无法保存录像任务，请检查磁盘空间和写入权限")
	errOfflineStopPending = errors.New("已停止监听，但未能保存设置。请检查磁盘空间和写入权限后重试")
	errOfflineStopped     = errors.New("尚未开启录像监听")
)

const offlinePending = "录像尚未写完，更新后会重新分析"

func newOfflineQueue(scopes *ScopeStore, broker *watchBroker, run offlineWorker, extraOrigins ...string) *offlineQueue {
	q := makeOfflineQueue(scopes, broker, run, extraOrigins...)
	q.initializeQueue()
	return q
}

func makeOfflineQueue(scopes *ScopeStore, broker *watchBroker, run offlineWorker, extraOrigins ...string) *offlineQueue {
	q := &offlineQueue{scopes: scopes, broker: broker, run: run, origins: slices.Clone(extraOrigins),
		wake: make(chan struct{}, 1), changed: make(chan struct{}), scan: make(chan struct{}, 1)}
	if scopes.configPath != "" {
		q.path = scopes.configPath + ".recordings.json"
	}
	return q
}

func (q *offlineQueue) initializeQueue() {
	q.mu.Lock()
	q.load()
	q.wg.Add(1)
	go q.work()
	q.mu.Unlock()
}

func (q *offlineQueue) Start(origin string) error {
	if !AllowedOrigin(origin, q.origins) {
		return errOfflineOrigin
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.startLocked()
}

func (q *offlineQueue) startLocked() error {
	if q.closed || q.run == nil {
		return errOfflineStopped
	}
	if !q.state.Enabled && q.diskEnabled {
		return errOfflineStopPending
	}
	if q.state.Enabled {
		if q.currentRoot() {
			return nil
		}
		q.stopLocked(errOfflineDirectory.Error())
		return errOfflineDirectory
	}
	root, grant, err := q.directory()
	if err != nil {
		return err
	}
	if root != q.state.Root || grant != q.state.watchGrant {
		q.state = offlineState{Root: root, watchGrant: grant, Seen: map[string]bool{}}
	}
	q.state.Enabled = true
	q.state.Paused = false
	q.problem = ""
	q.addHistoryLocked()
	if !q.currentRoot() {
		q.stopLocked(errOfflineDirectory.Error())
		return errOfflineDirectory
	}
	if !q.createGrant() {
		q.scopes.expireWatch(q.state.Revision)
		q.state.Enabled = false
		q.problem = errOfflineStorage.Error()
		q.notifyLocked()
		return errOfflineStorage
	}
	if err := q.saveLocked(); err != nil {
		return err
	}
	q.beginLocked()
	return nil
}

func (q *offlineQueue) beginLocked() {
	q.liveFromMs = time.Now().UnixMilli()
	q.ctx, q.cancel = context.WithCancel(context.Background())
	snapshot, events, unsub := q.broker.Subscribe()
	q.wg.Add(1)
	go q.observe(q.ctx, snapshot, events, unsub)
	q.signalLocked()
}

func (q *offlineQueue) Stop(origin string) error {
	if !AllowedOrigin(origin, q.origins) {
		return errOfflineOrigin
	}
	return q.TrayStop()
}

func (q *offlineQueue) TrayStop() error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.state.Enabled && !q.diskEnabled {
		return nil
	}
	return q.stopLocked("")
}

func (q *offlineQueue) stopLocked(problem string) error {
	if q.cancel != nil {
		q.cancel()
	}
	q.state.Enabled = false
	q.importAttempt = ""
	q.state.Paused = false
	q.revokeGrant()
	q.problem = problem
	q.interruptLocked(true)
	if problem == errOfflineDirectory.Error() {
		for _, job := range q.state.Jobs {
			job.unavailable()
		}
	}
	return q.saveLocked()
}

func (q *offlineQueue) interruptLocked(stop bool) {
	for _, r := range q.state.Jobs {
		r.stoppedAtMs = 0
		r.importAttempt = ""
		if r.Status == "analyzing" || stop && r.Status == "queued" {
			r.Status, r.Error = "failed", "分析已中断，可手动重试"
		}
	}
}

func (q *offlineQueue) ScopeChanged() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return
	}
	root, grant, err := q.directory()
	if q.state.Enabled && (err != nil || root != q.state.Root || grant != q.state.watchGrant) {
		if q.stopLocked(errOfflineDirectory.Error()) != nil {
			return
		}
	}
	if err == nil && !q.state.Enabled && (root != q.state.Root || grant != q.state.watchGrant) {
		q.startLocked()
	}
}

func (q *offlineQueue) Pause() error  { return q.setPaused(true, 0) }
func (q *offlineQueue) Resume() error { return q.setPaused(false, 0) }

func (q *offlineQueue) setPaused(paused bool, revision uint64) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || !q.state.Enabled {
		return errOfflineStopped
	}
	if revision != 0 && revision != q.state.Revision || !q.currentRoot() {
		return errOfflineDirectory
	}
	if q.state.Paused == paused {
		return nil
	}
	if !paused && q.importAttempt != "" {
		// Copies present at resume, including unfinished ones, are manual.
		if !q.rememberPresentLocked() {
			q.importAttempt = ""
		}
	}
	q.state.Paused = paused
	q.liveFromMs = time.Now().UnixMilli()
	if err := q.saveLocked(); err != nil {
		return err
	}
	select {
	case q.scan <- struct{}{}:
	default:
	}
	return nil
}

func (q *offlineQueue) Retry(origin, id string) error {
	if !AllowedOrigin(origin, q.origins) {
		return errOfflineOrigin
	}
	return q.enqueue(id, 0, true)
}

func (q *offlineQueue) enqueue(id string, revision uint64, retry bool) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || !q.state.Enabled {
		return errOfflineStopped
	}
	if revision != 0 && revision != q.state.Revision || !q.currentRoot() {
		return errOfflineDirectory
	}
	for _, r := range q.state.Jobs {
		if r.ID != id {
			continue
		}
		switch r.Status {
		case "queued", "analyzing", "ready", "empty":
			return nil
		case "unanalyzed":
			if retry {
				return errRecordingUnavailable
			}
		case "failed", "pending", "unavailable":
			if !retry {
				return errors.New("分析未完成，请重试")
			}
		default:
			return errRecordingUnavailable
		}
		r.stoppedAtMs = 0
		r.importAttempt = ""
		r.Status, r.Percent, r.Error, r.ErrorCode = "queued", 0, "", ""
		r.Count, r.RoomCount, r.Duration = 0, 0, 0
		if err := q.saveLocked(); err != nil {
			return err
		}
		q.signalLocked()
		return nil
	}
	return errRecordingUnavailable
}

func (q *offlineQueue) Recording(id string, revision uint64) (offlineInput, error) {
	q.mu.Lock()
	if !q.closed && q.state.Enabled && !q.currentRoot() {
		q.stopLocked(errOfflineDirectory.Error())
	}
	if q.closed || !q.state.Enabled || revision != q.state.Revision || revision == 0 {
		q.mu.Unlock()
		return offlineInput{}, errOfflineDirectory
	}
	var in offlineInput
	for _, r := range q.state.Jobs {
		if r.ID == id && r.Status != "unavailable" {
			in = q.inputLocked(r)
			break
		}
	}
	q.mu.Unlock()
	if in.ID == "" {
		return offlineInput{}, errRecordingUnavailable
	}
	if !in.Valid() {
		q.unavailable(in)
		return offlineInput{}, errRecordingUnavailable
	}
	return in, nil
}

func (q *offlineQueue) unavailable(in offlineInput) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || q.state.Revision != in.WatchRevision {
		return
	}
	for _, r := range q.state.Jobs {
		if r.ID == in.ID && r.Path == in.RelPath && r.Status != "unavailable" {
			r.unavailable()
			q.saveLocked()
			return
		}
	}
}

func (r *offlineRecord) unavailable() {
	if r.cancel != nil {
		r.cancel()
	}
	r.Status, r.Error, r.ErrorCode, r.stoppedAtMs = "unavailable", errRecordingUnavailable.Error(), "", 0
}

func (q *offlineQueue) Status(origin string) offlineStatus {
	if !AllowedOrigin(origin, q.origins) {
		return offlineStatus{Locked: true, Error: errOfflineOrigin.Error()}
	}
	return q.TrayStatus()
}

func (q *offlineQueue) TrayStatus() offlineStatus {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.statusLocked()
}

func (q *offlineQueue) statusLocked() offlineStatus {
	s := offlineStatus{Enabled: q.state.Enabled, Paused: q.state.Paused, StopPending: !q.state.Enabled && q.diskEnabled, WatchRevision: q.state.Revision, Error: q.problem, Jobs: make([]offlineJob, 0, len(q.state.Jobs))}
	if q.state.Root != "" {
		s.Folder = filepath.Base(q.state.Root)
	}
	for _, r := range q.state.Jobs {
		s.Jobs = append(s.Jobs, r.offlineJob)
	}
	return s
}

func (q *offlineQueue) notifyLocked() {
	close(q.changed)
	q.changed = make(chan struct{})
}

func (q *offlineQueue) Close() {
	q.mu.Lock()
	if !q.closed {
		q.closed = true
		if q.cancel != nil {
			q.cancel()
		}
		if q.grant != nil {
			q.grant.Close()
			q.grant = nil
		}
		close(q.wake)
		q.notifyLocked()
	}
	q.mu.Unlock()
	q.wg.Wait()
}

func (q *offlineQueue) signalLocked() {
	select {
	case q.wake <- struct{}{}:
	default:
	}
}

func (q *offlineQueue) work() {
	defer q.wg.Done()
	for range q.wake {
		for {
			q.mu.Lock()
			ctx, job, input := q.nextLocked()
			q.mu.Unlock()
			if job == nil {
				break
			}
			if !input.Valid() && !q.relocateQueued(ctx, job, &input) {
				q.finish(ctx, job, offlineResult{}, errRecordingUnavailable)
				continue
			}
			if ctx.Err() != nil {
				continue
			}
			jobCtx, cancel := context.WithCancel(input.ctx)
			result, err := q.run(jobCtx, input, func(stage string, percent int) {
				q.mu.Lock()
				defer q.mu.Unlock()
				if jobCtx.Err() != nil {
					return
				}
				if job.Status != "analyzing" || stage == "cutting" && !input.Valid() {
					cancel()
					return
				}
				if next := min(99, max(0, percent)); next != job.Percent {
					job.Percent = next
					q.notifyLocked()
				}
			})
			if !input.Valid() {
				err = errRecordingUnavailable
			} else if jobCtx.Err() != nil {
				err = jobCtx.Err()
			}
			cancel()
			q.finish(ctx, job, result, err)
		}
	}
}

func (q *offlineQueue) nextLocked() (context.Context, *offlineRecord, offlineInput) {
	if !q.closed && q.state.Enabled {
		for _, job := range q.state.Jobs {
			if job.Status != "queued" {
				continue
			}
			if !q.currentRoot() {
				q.stopLocked(errOfflineDirectory.Error())
				break
			}
			job.Status = "analyzing"
			if q.saveLocked() != nil {
				break
			}
			return q.ctx, job, q.inputLocked(job)
		}
	}
	return nil, nil, offlineInput{}
}

func (result offlineResult) analyzed() bool {
	return result.Status == "ready" && result.Count > 0 || result.Status == "empty" && result.Count == 0
}

func (job *offlineRecord) analyzed(result offlineResult) {
	job.importAttempt = ""
	job.Status, job.Count, job.RoomCount, job.Duration = result.Status, result.Count, result.RoomCount, result.Duration
	job.Percent, job.Error, job.ErrorCode = 100, "", ""
}

// A committed analysis is available to both viewers even while the same
// isolated browser is still preparing an authorized upload.
func (q *offlineQueue) publishAnalysis(in offlineInput, result offlineResult) bool {
	if !result.analyzed() || !in.Valid() {
		return false
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || !q.state.Enabled || q.state.Revision != in.WatchRevision || !in.authorized() {
		return false
	}
	for _, job := range q.state.Jobs {
		if job.ID == in.ID && job.Status == "analyzing" && job.ctx == in.ctx {
			job.analyzed(result)
			return q.saveLocked() == nil
		}
	}
	return false
}

func (q *offlineQueue) finish(ctx context.Context, job *offlineRecord, result offlineResult, err error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if ctx.Err() != nil || job.Status != "analyzing" {
		return
	}
	switch {
	case errors.Is(err, errRecordingUnavailable):
		job.unavailable()
	case err == nil && result.analyzed():
		job.analyzed(result)
	case err == nil && result.Status == "pending":
		job.Status, job.Error, job.Percent = "pending", offlinePending, 0
	default:
		var code offlineFailure
		if !errors.As(err, &code) || code.Error() == "" {
			code = errAnalysisFailed
		}
		job.Status, job.ErrorCode, job.Error = "failed", code, code.Error()
	}
	q.saveLocked()
}

func (q *offlineQueue) taskTimes(id string, revision uint64) (int64, int64, int64) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.state.Revision == revision && q.state.Enabled {
		for _, job := range q.state.Jobs {
			if job.ID == id && job.Status != "unavailable" {
				return job.ModTimeMs, int64(job.Duration*1000 + 0.5), job.CompletedAt
			}
		}
	}
	return 0, 0, 0
}
