package helper

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// FileEntry describes a discovered media file within a watched directory.
type FileEntry struct {
	changedAt int64
	Token     string `json:"token"`
	RelPath   string `json:"relPath"`
	Name      string `json:"name"`
	Size      int64  `json:"size"`
	ModTimeMs int64  `json:"modTimeMs"`
	Ready     bool   `json:"ready"`
}

// FileEvent is pushed over SSE whenever a watched recording changes state.
type FileEvent struct {
	Type      string `json:"type"` // created | modified | ready | removed
	Token     string `json:"token"`
	RelPath   string `json:"relPath"`
	Name      string `json:"name"`
	Size      int64  `json:"size"`
	ModTimeMs int64  `json:"modTimeMs"`
	Ready     bool   `json:"ready"`
}

// WatchSnapshot is sent on SSE connect and whenever the watched directory switches.
type WatchSnapshot struct {
	Scope string      `json:"scope"`
	Name  string      `json:"name"`
	Files []FileEntry `json:"files"`
}

type watchNotification struct {
	Snapshot *WatchSnapshot
	File     *FileEvent
}

type dirWatcher interface {
	Snapshot() []FileEntry
	Close()
}

var (
	videoExts = map[string]struct{}{
		".mp4": {}, ".mkv": {}, ".mov": {}, ".webm": {},
	}
	ignoredWatchDirs = map[string]struct{}{
		"_recording":                {},
		"_recording_obs":            {},
		"apexlocalcut":              {},
		"highlights":                {},
		"$recycle.bin":              {},
		"system volume information": {},
	}
	ignoredHighlightPattern = regexp.MustCompile(`(?i)__F\d+__|_未完成|_(击杀|击倒|剪辑|助攻|助攻击倒|冠军|倒地|被扶起|被复活|成盒|死亡)\d+\.`)
)

func isIgnoredWatchDir(name string) bool {
	if name == "" || strings.HasPrefix(name, ".") {
		return true
	}
	_, ignored := ignoredWatchDirs[strings.ToLower(name)]
	return ignored
}

func isCandidateWatchVideo(name string) bool {
	if name == "" || strings.HasPrefix(name, ".") || IsInternalTempName(name) {
		return false
	}
	if err := ValidateFileName(name); err != nil {
		return false
	}
	lower := strings.ToLower(name)
	for _, tmp := range []string{".tmp", ".part", ".crdownload", ".incomplete"} {
		if strings.HasSuffix(lower, tmp) {
			return false
		}
	}
	ext := filepath.Ext(lower)
	if _, ok := videoExts[ext]; !ok {
		return false
	}
	return !ignoredHighlightPattern.MatchString(name)
}

// scanWatchDirEntries recursively scans root for candidate recordings, skipping symlinks
// and excluded directories (e.g., _recording_obs, highlights, ApexLocalCut).
func scanWatchDirEntries(root string) map[string]FileEntry {
	return scanWatchFiles(root, false)
}

func scanWatchFiles(root string, trackChanges bool) map[string]FileEntry {
	files, _ := watchInventory(root, trackChanges)
	return files
}

// Regular polling can use partial results. A consent boundary needs to
// distinguish an empty folder from one we could not fully enumerate.
func watchInventory(root string, trackChanges bool) (map[string]FileEntry, bool) {
	out := make(map[string]FileEntry)
	if root == "" {
		return out, false
	}
	canonicalRoot, err := ResolveDirectory(root)
	if err != nil {
		return out, false
	}
	complete := true
	err = filepath.WalkDir(canonicalRoot, func(current string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			complete = false
			return nil
		}
		if current == canonicalRoot {
			return nil
		}
		name := d.Name()
		if d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		relRaw, err := filepath.Rel(canonicalRoot, current)
		if err != nil {
			complete = false
			return nil
		}
		relSlash := filepath.ToSlash(relRaw)
		if d.IsDir() {
			if isIgnoredWatchDir(name) || strings.Count(relSlash, "/") >= 7 {
				return filepath.SkipDir
			}
			return nil
		}
		if !isCandidateWatchVideo(name) {
			return nil
		}
		rel, err := ValidateRelPath(relSlash)
		if err != nil {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			complete = false
			return nil
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		entry := FileEntry{
			Token:     EncodeRelPathToken(rel),
			RelPath:   rel,
			Name:      name,
			Size:      info.Size(),
			ModTimeMs: info.ModTime().UnixMilli(),
			Ready:     false,
		}
		if trackChanges {
			entry.changedAt = watchChangeTime(info)
		}
		out[rel] = entry
		return nil
	})
	return out, complete && err == nil
}

func sortFileEntries(m map[string]FileEntry) []FileEntry {
	list := make([]FileEntry, 0, len(m))
	for _, e := range m {
		list = append(list, e)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].ModTimeMs != list[j].ModTimeMs {
			return list[i].ModTimeMs > list[j].ModTimeMs
		}
		return list[i].RelPath < list[j].RelPath
	})
	return list
}

// watchBroker coordinates one active dirWatcher for a watched scope
// and fans out snapshot/file events to SSE clients.
type watchBroker struct {
	mu      sync.Mutex
	scope   string
	dir     string
	rootID  string
	watcher dirWatcher
	subs    map[chan watchNotification]struct{}
	closed  bool
}

func newWatchBroker(scope string) *watchBroker {
	if scope == "" {
		scope = ScopeWatch
	}
	return &watchBroker{
		scope: scope,
		subs:  make(map[chan watchNotification]struct{}),
	}
}

func (b *watchBroker) SetDir(dir string) {
	var id string
	if dir != "" {
		id = recordingDirectoryID(dir)
	}
	b.mu.Lock()
	if b.closed || b.dir == dir && id != "" && b.rootID == id && b.watcher != nil {
		b.mu.Unlock()
		return
	}
	old := b.watcher
	b.watcher = nil
	b.dir, b.rootID = dir, id
	b.mu.Unlock()

	if old != nil {
		old.Close()
	}

	var next dirWatcher
	if dir != "" {
		next = newDirWatcher(dir, func(ev FileEvent) {
			b.broadcast(watchNotification{File: &ev})
		})
	}

	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		if next != nil {
			next.Close()
		}
		return
	}
	b.watcher = next
	snap := b.snapshotLocked()
	b.mu.Unlock()

	b.broadcast(watchNotification{Snapshot: &snap})
}

func (b *watchBroker) snapshotLocked() WatchSnapshot {
	if b.dir == "" || b.watcher == nil {
		return WatchSnapshot{Scope: b.scope, Files: []FileEntry{}}
	}
	files := b.watcher.Snapshot()
	if files == nil {
		files = []FileEntry{}
	}
	return WatchSnapshot{
		Scope: b.scope,
		Name:  filepath.Base(b.dir),
		Files: files,
	}
}

func (b *watchBroker) Snapshot() WatchSnapshot {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.snapshotLocked()
}

func (b *watchBroker) Subscribe() (WatchSnapshot, chan watchNotification, func()) {
	ch := make(chan watchNotification, 64)
	b.mu.Lock()
	b.subs[ch] = struct{}{}
	snap := b.snapshotLocked()
	b.mu.Unlock()

	unsub := func() {
		b.mu.Lock()
		if _, ok := b.subs[ch]; ok {
			delete(b.subs, ch)
			close(ch)
		}
		b.mu.Unlock()
	}
	return snap, ch, unsub
}

func (b *watchBroker) broadcast(n watchNotification) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for ch := range b.subs {
		select {
		case ch <- n:
		default:
			// Drop oldest event if subscriber is slow so watcher never stalls.
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- n:
			default:
			}
		}
	}
}

func (b *watchBroker) Close() {
	b.mu.Lock()
	b.closed = true
	w := b.watcher
	b.watcher = nil
	for ch := range b.subs {
		delete(b.subs, ch)
		close(ch)
	}
	b.mu.Unlock()
	if w != nil {
		w.Close()
	}
}
