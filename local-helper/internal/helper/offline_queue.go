package helper

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
)

type offlineInput struct {
	ID, Origin, Root string
	FileEntry
	CompletedAt int64
}

type offlineResult struct {
	Status string
	Count  int
	Output string
}

type offlineWorker func(context.Context, offlineInput, func(stage string, percent int)) (offlineResult, error)

type offlineStatus struct {
	Enabled     bool         `json:"enabled"`
	StopPending bool         `json:"stopPending,omitempty"`
	Locked      bool         `json:"locked"`
	Folder      string       `json:"folder,omitempty"`
	Error       string       `json:"error,omitempty"`
	Jobs        []offlineJob `json:"jobs,omitempty"`
}

type offlineJob struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	CompletedAt int64  `json:"completedAt"`
	Status      string `json:"status"`
	Percent     int    `json:"percent"`
	Count       int    `json:"count"`
	Output      string `json:"output,omitempty"`
	Error       string `json:"error,omitempty"`
}

type offlineRecord struct {
	offlineJob
	Path, SourceID  string
	Size, ModTimeMs int64
}

func (r *offlineRecord) input(origin, root string) offlineInput {
	return offlineInput{ID: r.ID, Origin: origin, Root: root, CompletedAt: r.CompletedAt, FileEntry: FileEntry{
		Name: r.Name, Token: EncodeRelPathToken(r.Path), RelPath: r.Path, Size: r.Size, ModTimeMs: r.ModTimeMs, Ready: true,
	}}
}

type offlineState struct {
	Enabled              bool
	Origin, Root, RootID string
	Grant, GrantID       string
	Seen                 map[string]bool
	Jobs                 []*offlineRecord
}

type offlineQueue struct {
	mu          sync.Mutex
	wg          sync.WaitGroup
	scopes      *ScopeStore
	broker      *watchBroker
	run         offlineWorker
	origins     []string
	path        string
	checkpoint  offlineCheckpoint
	diskEnabled bool
	grant       *os.File
	state       offlineState
	problem     string
	ctx         context.Context
	cancel      context.CancelFunc
	wake        chan struct{}
	closed      bool
}

var (
	errOfflineOrigin      = errors.New("另一网站正在使用此目录，请从原网站管理")
	errOfflineDirectory   = errors.New("录像目录已改变或不可用，请重新授权")
	errOfflineStorage     = errors.New("无法保存本机剪辑队列，请检查磁盘空间和写入权限")
	errOfflineStopPending = errors.New("本次剪辑已停止，但停用设置未保存。重启助手前，请解除文件占用或恢复写入权限，再次点击停止")
	errOfflineStopped     = errors.New("本机后台剪辑已停止")
)

const offlineReview = "可能已有成片，请先到 ApexLocalCut 检查，避免重复剪辑"
const offlinePending = "录像尚未写完，更新后会重新分析"

func newOfflineQueue(scopes *ScopeStore, broker *watchBroker, run offlineWorker, extraOrigins ...string) *offlineQueue {
	q := &offlineQueue{scopes: scopes, broker: broker, run: run, origins: slices.Clone(extraOrigins), wake: make(chan struct{}, 1)}
	if scopes.configPath != "" {
		q.path = scopes.configPath + ".offline.json"
	}
	q.load()
	q.wg.Add(1)
	go q.work()
	return q
}

func (q *offlineQueue) Start(origin string) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || q.run == nil {
		return errOfflineStopped
	}
	if !AllowedOrigin(origin, q.origins) {
		return errors.New("请从已配对的网站开启本机剪辑")
	}
	if !q.state.Enabled && q.diskEnabled {
		if origin != q.state.Origin {
			return errOfflineOrigin
		}
		return errOfflineStopPending
	}
	if q.state.Enabled {
		if q.state.Origin != origin {
			return errOfflineOrigin
		}
		if q.currentRoot() {
			return nil
		}
		q.stopLocked(errOfflineDirectory.Error())
		return errOfflineDirectory
	}
	root, id, err := q.directory()
	if err != nil {
		return err
	}
	next := offlineState{Enabled: true, Origin: origin, Root: root, RootID: id, Seen: map[string]bool{}}
	if prev := q.state; prev.Origin == origin && prev.Root == root && prev.RootID == id {
		next.Jobs = prev.Jobs
		next.Seen = prev.Seen
	}
	for _, e := range scanWatchDirEntries(root) {
		markExistingRecording(next.Seen, root, e)
	}
	q.state = next
	q.problem = ""
	if !q.currentRoot() {
		q.stopLocked(errOfflineDirectory.Error())
		return errOfflineDirectory
	}
	if !q.createGrant() {
		q.state.Enabled = false
		q.problem = errOfflineStorage.Error()
		return errOfflineStorage
	}
	if err := q.saveLocked(); err != nil {
		return err
	}
	q.beginLocked()
	return nil
}

func (q *offlineQueue) beginLocked() {
	q.ctx, q.cancel = context.WithCancel(context.Background())
	snapshot, events, unsub := q.broker.Subscribe()
	q.wg.Add(1)
	go q.observe(q.ctx, snapshot, events, unsub)
	q.signalLocked()
}

func (q *offlineQueue) Stop(origin string) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !AllowedOrigin(origin, q.origins) {
		return errOfflineOrigin
	}
	if !q.state.Enabled && !q.diskEnabled {
		return nil
	}
	if q.state.Origin != origin {
		return errOfflineOrigin
	}
	return q.stopLocked("")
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
	q.revokeGrant()
	q.problem = problem
	q.interruptLocked(true)
	return q.saveLocked()
}

func (q *offlineQueue) interruptLocked(stop bool) {
	for _, r := range q.state.Jobs {
		switch r.Status {
		case "cutting":
			r.Status, r.Error = "review", offlineReview
		case "analyzing":
			r.Status, r.Error = "failed", "分析已中断，可手动重试"
		case "queued":
			if stop {
				r.Status, r.Error = "failed", "已停止，可重新开启后手动重试"
			}
		}
	}
}

func (q *offlineQueue) ScopeChanged() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.closed && q.state.Enabled && !q.currentRoot() {
		q.stopLocked(errOfflineDirectory.Error())
	}
}

func (q *offlineQueue) Retry(origin, id string) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || !q.state.Enabled {
		return errOfflineStopped
	}
	if q.state.Origin != origin {
		return errOfflineOrigin
	}
	if !q.currentRoot() {
		q.stopLocked(errOfflineDirectory.Error())
		return errOfflineDirectory
	}
	for _, r := range q.state.Jobs {
		if r.ID == id && (r.Status == "failed" || r.Status == "pending") {
			r.Status, r.Percent, r.Error = "queued", 0, ""
			if err := q.saveLocked(); err != nil {
				return err
			}
			q.signalLocked()
			return nil
		}
	}
	return errors.New("该任务不能重试，请先检查已有成片")
}

func (q *offlineQueue) Status(origin string) offlineStatus {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !AllowedOrigin(origin, q.origins) || q.state.Origin != "" && origin != q.state.Origin {
		if q.state.Enabled || q.diskEnabled {
			return offlineStatus{Enabled: q.state.Enabled, Locked: true, Error: errOfflineOrigin.Error()}
		}
		return offlineStatus{}
	}
	return q.statusLocked()
}

func (q *offlineQueue) TrayStatus() offlineStatus {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.statusLocked()
}

func (q *offlineQueue) statusLocked() offlineStatus {
	s := offlineStatus{Enabled: q.state.Enabled, StopPending: !q.state.Enabled && q.diskEnabled}
	if q.state.Root != "" {
		s.Folder = filepath.Base(q.state.Root)
	}
	s.Error = q.problem
	for _, r := range q.state.Jobs {
		s.Jobs = append(s.Jobs, r.offlineJob)
	}
	return s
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
			if !job.readable(input) && !q.relocateQueued(ctx, job, &input) {
				q.finish(ctx, job, offlineResult{}, errors.New("原录像已变化或无法读取"))
				continue
			}
			if ctx.Err() != nil {
				continue
			}
			jobCtx, cancel := context.WithCancel(ctx)
			result, err := q.run(jobCtx, input, func(stage string, percent int) {
				q.mu.Lock()
				defer q.mu.Unlock()
				if jobCtx.Err() != nil || job.Status != "analyzing" && job.Status != "cutting" {
					return
				}
				if stage == "cutting" && job.Status != "cutting" {
					if !q.currentRoot() {
						q.stopLocked(errOfflineDirectory.Error())
						return
					}
					if !job.readable(input) {
						cancel()
						return
					}
					job.Status = "cutting"
					if q.saveLocked() != nil {
						return
					}
				}
				job.Percent = min(99, max(0, percent))
			})
			if jobCtx.Err() != nil {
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
			return q.ctx, job, job.input(q.state.Origin, q.state.Root)
		}
	}
	return nil, nil, offlineInput{}
}

func (q *offlineQueue) finish(ctx context.Context, job *offlineRecord, result offlineResult, err error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if ctx.Err() != nil {
		return
	}
	output, invalid := ValidateRelPath(result.Output)
	switch {
	case err == nil && result.Status == "done" && result.Count > 0 && invalid == nil:
		job.Status, job.Count, job.Output, job.Percent = "done", result.Count, output, 100
	case job.Status == "cutting" || result.Count > 0 || result.Output != "":
		job.Status, job.Error = "review", offlineReview
	case err == nil && result.Status == "empty" && result.Count == 0:
		job.Status, job.Percent = "empty", 100
	case err == nil && result.Status == "pending":
		job.Status, job.Error, job.Percent = "pending", offlinePending, 0
	default:
		job.Status, job.Error = "failed", "未能分析原录像，请确认文件完整、可读后重试"
	}
	q.saveLocked()
}
