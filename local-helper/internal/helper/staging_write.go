package helper

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"time"
)

type stageWriteRequest struct {
	stageKey
	Scope string `json:"scope"`
	Name  string `json:"name"`
}

type extent struct{ start, end int64 }

type stageWrite struct {
	stageWriteRequest
	writeTemp
	area            *stagingArea
	id, owner, root string
	rootInfo        os.FileInfo
	expected        string
	lastUse         time.Time
	reserved        int64
	mu              sync.Mutex
	extents         []extent
	done            bool
}

func (a *stagingArea) begin(req stageWriteRequest, owner string) (*stageWrite, error) {
	if !req.stageKey.valid() || req.Scope != stageSaved && req.Scope != stagePrivate ||
		ValidateFileName(req.Name) != nil || !isRoomVideo(req.Name) {
		return nil, errInvalidName
	}
	if !a.current(req.stageKey) {
		return nil, errStageUnavailable
	}
	if !a.available() {
		return nil, errInvalidDir
	}
	id, err := randomWriteID()
	if err != nil {
		return nil, err
	}
	w := &stageWrite{stageWriteRequest: req, area: a, id: id, owner: owner, root: a.dir, rootInfo: a.info, lastUse: time.Now()}
	if req.Scope == stageSaved {
		w.root, err = a.server.scopes.Get(ScopeExport)
		if err != nil {
			return nil, err
		}
		w.rootInfo, err = os.Lstat(w.root)
		if err != nil {
			return nil, err
		}
		if err = w.canSave(); err != nil {
			return nil, err
		}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.ctx.Err() != nil {
		return nil, errStageUnavailable
	}
	if len(a.writes) >= 128 || len(a.entries)+len(a.writes) >= stageIndexLimit && req.Scope == stagePrivate {
		return nil, errStageBusy
	}
	path := a.path(id, ".part")
	if req.Scope == stageSaved {
		for _, old := range a.writes {
			if old.Scope == stageSaved && old.root == w.root && old.Name == w.Name {
				return nil, os.ErrExist
			}
		}
		path = filepath.Join(w.root, tempFilePrefix+id+tempFileSuffix)
	}
	w.writeTemp, err = createWriteTemp(path, w.rootInfo, 0600)
	if err != nil {
		return nil, err
	}
	a.writes[id] = w
	return w, nil
}

func (w *stageWrite) canSave() error {
	a := w.area
	export, err := a.server.scopes.Get(ScopeExport)
	if err != nil {
		return err
	}
	if export != w.root || recordingFolderOverlap(a.dir, export) {
		return errInvalidDir
	}
	current, err := os.Lstat(export)
	if err != nil || !current.IsDir() || !os.SameFile(w.rootInfo, current) {
		return errInvalidDir
	}
	dest, err := ValidateTargetForWrite(export, w.Name)
	if err != nil {
		return err
	}
	if _, err = os.Lstat(dest); err == nil {
		return os.ErrExist
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (w *stageWrite) reserve(end int64) error {
	a := w.area
	a.mu.Lock()
	defer a.mu.Unlock()
	if w.Scope == stagePrivate && end > w.reserved {
		delta := end - w.reserved
		var cacheUsed int64
		if a.server.cache != nil {
			// Maintain staging.mu -> cache.mu lock order with pure-memory reads.
			cacheUsed = a.server.cache.StatsSnapshot().UsedBytes
		}
		if end > maxUploadSize || cacheUsed+a.used+delta > a.server.scopes.RoomCacheMaxBytes() {
			return errCacheQuota
		}
		a.used += delta
		w.reserved = end
	}
	w.lastUse = time.Now()
	return nil
}

func (w *stageWrite) addExtent(start, end int64) {
	span := extent{start, end}
	i := 0
	for i < len(w.extents) && w.extents[i].end < start {
		i++
	}
	j := i
	for j < len(w.extents) && w.extents[j].start <= end {
		span.start = min(span.start, w.extents[j].start)
		span.end = max(span.end, w.extents[j].end)
		j++
	}
	w.extents = slices.Replace(w.extents, i, j, span)
}

func (w *stageWrite) write(offset, length int64, body io.Reader) error {
	if offset < 0 || length < 1 || length > uploadChunkSize || offset > 1<<50 {
		return errInvalidChunk
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.done {
		return errWriteClosed
	}
	if !w.area.current(w.stageKey) {
		return w.finish(nil, errStageUnavailable)
	}
	if w.Scope == stageSaved {
		if err := w.canSave(); err != nil {
			return w.finish(nil, err)
		}
	}
	if len(w.extents) > 2048 {
		return w.finish(nil, errInvalidChunk)
	}
	if err := w.reserve(offset + length); err != nil {
		return w.finish(nil, err)
	}
	_, err := io.CopyN(io.NewOffsetWriter(w.file, offset), body, length)
	if err != nil {
		return w.finish(nil, err)
	}
	w.addExtent(offset, offset+length)
	return nil
}

func (w *stageWrite) abort() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.done {
		return nil
	}
	return w.finish(nil, nil)
}

func (w *stageWrite) abortIdle(now time.Time) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.done && now.Sub(w.lastUse) >= roomDisconnectGrace {
		_ = w.finish(nil, nil)
	}
}

type stageCleanupError struct {
	cause        error
	folder, temp string
}

func (e *stageCleanupError) Error() string {
	return "无法清理" + e.folder + "中的临时文件 " + e.temp + "，请检查目录写入权限后重试"
}

func (w *stageWrite) finish(e *stageEntry, cause error) error {
	w.done = true
	a := w.area
	_ = w.file.Close()
	if err := w.removeTemp(); err != nil && e == nil {
		folder := "助手暂存目录"
		if w.Scope == stageSaved {
			folder = "当次输出目录「" + filepath.Base(w.root) + "」"
		}
		cause = &stageCleanupError{cause: cause, folder: folder, temp: filepath.Base(w.file.Name())}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.writes, w.id)
	if e != nil {
		a.entries[e.ID] = e
		a.trimSavedLocked()
	} else {
		a.used -= w.reserved
	}
	return cause
}

func (a *stagingArea) trimSavedLocked() {
	if len(a.entries) <= stageIndexLimit {
		return
	}
	var oldest *stageEntry
	for _, e := range a.entries {
		if e.Saved && e.refs == 0 && (oldest == nil || e.lastUse.Before(oldest.lastUse)) {
			oldest = e
		}
	}
	if oldest != nil {
		delete(a.entries, oldest.ID)
		if a.available() {
			_ = os.Remove(a.path(oldest.ID, ".json"))
		}
	}
}

func (w *stageWrite) commit(ctx context.Context, m stageMedia, guard func() bool) (artifact *stageArtifact, err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.done {
		return nil, errWriteClosed
	}
	var result *stageEntry
	defer func() { err = w.finish(result, err) }()
	if !m.valid() || len(w.extents) != 1 || w.extents[0] != (extent{0, m.Size}) ||
		m.ActualRange.Start > w.RequestedRange.Start+0.001 || m.ActualRange.End < w.RequestedRange.End-0.001 {
		return nil, errStageIncomplete
	}
	a := w.area
	if !a.current(w.stageKey) || !guard() {
		return nil, errStageUnavailable
	}
	if err := w.file.Sync(); err != nil {
		return nil, err
	}
	info, err := w.file.Stat()
	if err != nil || info.Size() != m.Size {
		return nil, errStageIncomplete
	}
	identity := uploadFileID(w.file, info)
	if identity == "" {
		return nil, errStageMissing
	}
	hash, _, err := a.server.uploads.fileFingerprint(ctx, io.NewSectionReader(w.file, 0, m.Size), m.Size)
	if err != nil {
		return nil, err
	}
	if w.expected != "" && hash != w.expected {
		return nil, errStageMissing
	}
	if err = w.file.Close(); err != nil {
		return nil, err
	}
	if ctx.Err() != nil || !a.current(w.stageKey) || !a.available() || !guard() {
		return nil, errStageUnavailable
	}
	if w.Scope == stageSaved {
		if err := w.canSave(); err != nil {
			return nil, err
		}
	}
	current, err := os.Lstat(w.file.Name())
	if err != nil || !os.SameFile(info, current) || current.Size() != m.Size || runtime.GOOS != "windows" && !current.ModTime().Equal(info.ModTime()) {
		return nil, errStageMissing
	}
	e := &stageEntry{stageArtifact: stageArtifact{stageKey: w.stageKey, stageMedia: m, ID: w.id, Scope: w.Scope, Name: w.Name, Fingerprint: hash, Saved: w.Scope == stageSaved},
		Root: w.root, Identity: identity, Modified: current.ModTime().UnixNano(), lastUse: time.Now()}
	if err = a.persist(e.ID, ".json", e); err != nil {
		return nil, err
	}
	if ctx.Err() != nil || !guard() || !a.current(w.stageKey) {
		err = errStageUnavailable
	} else if e.Saved {
		if err = w.canSave(); err == nil {
			err = w.publish()
		}
	} else {
		err = os.Rename(w.file.Name(), a.path(w.id, ".mp4"))
	}
	if err != nil {
		_ = os.Remove(a.path(e.ID, ".json"))
		return nil, err
	}
	result = e
	return &e.stageArtifact, nil
}

func (w *stageWrite) publish() error {
	target := filepath.Join(w.root, w.Name)
	if w.area.server.cfg.ReplaceFunc != nil {
		return w.area.server.cfg.ReplaceFunc(w.file.Name(), target)
	}
	if err := os.Link(w.file.Name(), target); err == nil || errors.Is(err, os.ErrExist) {
		return err
	}
	// FAT volumes cannot install a hard link. Reserve the vacant filename before publishing.
	f, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	reservation, err := f.Stat()
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = atomicReplace(w.file.Name(), target); err != nil {
		if latest, e := os.Lstat(target); e == nil && os.SameFile(latest, reservation) {
			_ = os.Remove(target)
		}
	}
	return err
}

func (a *stagingArea) save(ctx context.Context, e *stageEntry, name string) (*stageArtifact, error) {
	if e.Saved {
		if _, err := a.verify(ctx, e); err != nil {
			return nil, err
		}
		return &e.stageArtifact, nil
	}
	if hit, err := a.lookup(e.stageKey); err != nil || hit != nil && hit.Saved {
		return hit, err
	}
	file, err := a.file(e)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	w, err := a.begin(stageWriteRequest{stageKey: e.stageKey, Scope: stageSaved, Name: name}, "")
	if err != nil {
		return nil, err
	}
	defer w.abort()
	w.expected = e.Fingerprint
	for offset := int64(0); offset < e.Size; offset += uploadChunkSize {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if err = w.write(offset, min(uploadChunkSize, e.Size-offset), file); err != nil {
			return nil, err
		}
	}
	return w.commit(ctx, e.stageMedia, func() bool {
		f, err := a.file(e)
		if err != nil {
			return false
		}
		f.Close()
		return true
	})
}
