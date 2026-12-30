//go:build !windows

package helper

import (
	"sync"
	"time"
)

const (
	pollInterval    = 80 * time.Millisecond
	stableThreshold = 150 * time.Millisecond
)

type trackedFile struct {
	entry       FileEntry
	lastChanged time.Time
}

type pollingWatcher struct {
	watchDir string
	emit     func(FileEvent)

	mu     sync.Mutex
	files  map[string]*trackedFile
	stopCh chan struct{}
	done   chan struct{}
	closed bool
}

func newDirWatcher(watchDir string, emit func(FileEvent)) dirWatcher {
	now := time.Now()
	w := &pollingWatcher{
		watchDir: watchDir,
		emit:     emit,
		files:    make(map[string]*trackedFile),
		stopCh:   make(chan struct{}),
		done:     make(chan struct{}),
	}
	for rel, entry := range scanWatchFiles(watchDir, true) {
		entry.Ready = entry.Size > 0
		w.files[rel] = &trackedFile{entry: entry, lastChanged: now.Add(-stableThreshold)}
	}
	go w.run()
	return w
}

func (w *pollingWatcher) run() {
	defer close(w.done)
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-w.stopCh:
			return
		case <-ticker.C:
			w.reconcile()
		}
	}
}

func (w *pollingWatcher) reconcile() {
	scanned := scanWatchFiles(w.watchDir, true)
	now := time.Now()
	var events []FileEvent

	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}

	for rel, prev := range w.files {
		if _, ok := scanned[rel]; !ok {
			delete(w.files, rel)
			events = append(events, FileEvent{
				Type:      "removed",
				Token:     prev.entry.Token,
				RelPath:   prev.entry.RelPath,
				Name:      prev.entry.Name,
				Size:      prev.entry.Size,
				ModTimeMs: prev.entry.ModTimeMs,
				Ready:     false,
			})
		}
	}

	for rel, cur := range scanned {
		prev, existed := w.files[rel]
		if !existed {
			cur.Ready = false
			w.files[rel] = &trackedFile{entry: cur, lastChanged: now}
			events = append(events, FileEvent{
				Type:      "created",
				Token:     cur.Token,
				RelPath:   cur.RelPath,
				Name:      cur.Name,
				Size:      cur.Size,
				ModTimeMs: cur.ModTimeMs,
				Ready:     false,
			})
			continue
		}
		if prev.entry.Size != cur.Size || prev.entry.ModTimeMs != cur.ModTimeMs || prev.entry.changedAt != cur.changedAt {
			cur.Ready = false
			prev.entry = cur
			prev.lastChanged = now
			events = append(events, FileEvent{
				Type:      "modified",
				Token:     cur.Token,
				RelPath:   cur.RelPath,
				Name:      cur.Name,
				Size:      cur.Size,
				ModTimeMs: cur.ModTimeMs,
				Ready:     false,
			})
			continue
		}
		if !prev.entry.Ready && prev.entry.Size > 0 && now.Sub(prev.lastChanged) >= stableThreshold {
			prev.entry.Ready = true
			events = append(events, FileEvent{
				Type:      "ready",
				Token:     prev.entry.Token,
				RelPath:   prev.entry.RelPath,
				Name:      prev.entry.Name,
				Size:      prev.entry.Size,
				ModTimeMs: prev.entry.ModTimeMs,
				Ready:     true,
			})
		}
	}
	w.mu.Unlock()

	for _, ev := range events {
		w.emit(ev)
	}
}

func (w *pollingWatcher) Snapshot() []FileEntry {
	w.mu.Lock()
	defer w.mu.Unlock()
	m := make(map[string]FileEntry, len(w.files))
	for rel, tf := range w.files {
		m[rel] = tf.entry
	}
	return sortFileEntries(m)
}

func (w *pollingWatcher) Close() {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.closed = true
	close(w.stopCh)
	w.mu.Unlock()
	<-w.done
}
