package helper

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const offlineTestOrigin = "http://127.0.0.1:18935"

type offlineTest struct {
	*testing.T
	root, config string
	scopes       *ScopeStore
	broker       *watchBroker
	queue        *offlineQueue
}

func newOfflineTest(t *testing.T) *offlineTest {
	t.Helper()
	base := t.TempDir()
	root := filepath.Join(base, "Recordings")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(base, "config", "helper.json")
	if err := os.MkdirAll(filepath.Dir(config), 0700); err != nil {
		t.Fatal(err)
	}
	dir, err := ResolveDirectory(root)
	if err != nil {
		t.Fatal(err)
	}
	h := &offlineTest{T: t, root: dir, config: config}
	t.Cleanup(h.close)
	return h
}

func (h *offlineTest) close() {
	if h.queue != nil {
		h.queue.Close()
		h.broker.Close()
		h.queue = nil
	}
}

func (h *offlineTest) launch(worker offlineWorker) {
	h.Helper()
	h.close()
	h.scopes = NewScopeStore(h.config)
	// Match NewServer: the initial selection and queue creation happen in
	// the same process. Later launches must recover from the persisted grant.
	if _, err := os.Stat(h.config); errors.Is(err, os.ErrNotExist) {
		if _, err := h.scopes.Set(ScopeWatch, h.root); err != nil {
			h.Fatal(err)
		}
	}
	h.broker = newWatchBroker(ScopeWatch)
	if root, err := h.scopes.Get(ScopeWatch); err == nil {
		h.broker.SetDir(root)
	}
	h.queue = newOfflineQueue(h.scopes, h.broker, worker)
}

func (h *offlineTest) add(rel string) string {
	h.Helper()
	return h.addFixture(rel, "B.mp4")
}

func (h *offlineTest) addFixture(rel, fixture string) string {
	h.Helper()
	dst := filepath.Join(h.root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(dst), 0700); err != nil {
		h.Fatal(err)
	}
	media, err := os.ReadFile(filepath.Join("../../../tests/fixtures/recordings-v1", fixture))
	if err != nil {
		h.Fatal(err)
	}
	if err := os.WriteFile(dst, media, 0600); err != nil {
		h.Fatal(err)
	}
	return dst
}

func (h *offlineTest) start() {
	h.Helper()
	if err := h.queue.Start(offlineTestOrigin); err != nil {
		h.Fatal(err)
	}
}

func (h *offlineTest) wait(match func(offlineStatus) bool) offlineStatus {
	h.Helper()
	deadline := time.Now().Add(12 * time.Second)
	for {
		s := h.queue.Status(offlineTestOrigin)
		if match(s) {
			return s
		}
		if time.Now().After(deadline) {
			h.Fatalf("offline status did not converge: %+v", s)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestOfflineQueueConsentIsolationAndRestart(t *testing.T) {
	h := newOfflineTest(t)
	h.add("old.mp4")
	seen := make(chan offlineInput, 16)
	worker := func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		seen <- input
		report("analyzing", 70)
		return offlineResult{Status: "ready", Count: 1, Duration: 60}, nil
	}
	h.launch(worker)
	const other = "https://review.fpslocalcut.top"
	if !h.queue.Status(offlineTestOrigin).Enabled || h.queue.Start("https://untrusted.invalid") == nil || h.queue.Start(other) != nil {
		t.Fatal("directory grant or origin verification failed")
	}
	for _, path := range []string{"ApexLocalCut/previous.mp4", "a/_recording_obs/raw.mp4", "highlights/game.mp4", "clip__F02__.mp4", "temp/movie.mp4", "match.tmp.mp4"} {
		h.add(path)
	}
	_ = os.Symlink(filepath.Join(h.root, "old.mp4"), filepath.Join(h.root, "shortcut.mp4"))
	created := time.Now().UnixMilli()
	h.add("2026-12/fresh.mp4")
	done := h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 2 && s.Jobs[1].Status == "ready" })
	first := <-seen
	if first.Root != h.root || first.Name != "fresh.mp4" || first.RelPath != "2026-12/fresh.mp4" || !first.Ready || first.CompletedAt < created || first.CompletedAt > time.Now().UnixMilli() || first.ID == "" {
		t.Fatalf("unexpected first ready recording %+v", first)
	}
	if done.Jobs[1].ID != first.ID || done.Jobs[1].CompletedAt != first.CompletedAt || done.Jobs[1].Percent != 100 || done.Jobs[1].Count != 1 || done.Jobs[1].Duration != 60 {
		t.Fatal("lost worker result", done)
	}
	shared := h.queue.Status(other)
	if !shared.Enabled || shared.Locked || shared.Folder != "Recordings" || len(shared.Jobs) != 2 || shared.Jobs[1] != done.Jobs[1] {
		t.Fatal("room could not read the same analysis")
	}
	payload, _ := json.Marshal(done)
	for _, private := range []string{first.Root, first.RelPath, first.Token, first.SourceID, first.Sample} {
		if bytes.Contains(payload, []byte(private)) {
			t.Fatal("exposed local or private information")
		}
	}
	h.start()
	h.close()
	h.add("while-helper-closed.mp4")
	h.launch(worker)
	resumed := h.wait(func(s offlineStatus) bool {
		return len(s.Jobs) == 3 && s.Jobs[0].Status == "unanalyzed" && s.Jobs[1].Status == "ready" && s.Jobs[2].Status == "ready"
	})
	if len(seen) != 1 || !resumed.Enabled {
		t.Fatal("replayed a consumed recording or lost the downtime recording")
	}
	if next := <-seen; next.Name != "while-helper-closed.mp4" || next.StoppedAtMs != 0 {
		t.Fatal("a downtime recording was marked as a live stop")
	}
	if err := h.queue.Stop(other); err != nil {
		t.Fatal(err)
	}
	h.close()
	h.add("after-revoke.mp4")
	h.launch(worker)
	if h.queue.Status(offlineTestOrigin).Enabled {
		t.Fatal("revoked authorization returned on restart")
	}
	h.start()
	h.add("confirmed-again.mp4")
	h.wait(func(s offlineStatus) bool { return len(seen) > 0 })
	if next := <-seen; next.Name != "confirmed-again.mp4" {
		t.Fatal("processed a recording from the revoked interval")
	}
}

func TestOfflineQueueOneWorkerAndStableTimeDuringLongJob(t *testing.T) {
	h := newOfflineTest(t)
	var active atomic.Int32
	started := make(chan offlineInput, 4)
	release := make(chan struct{})
	h.launch(func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		if active.Add(1) != 1 {
			t.Error("offline jobs ran concurrently")
		}
		defer active.Add(-1)
		started <- input
		report("analyzing", 24)
		select {
		case <-ctx.Done():
			return offlineResult{}, ctx.Err()
		case <-release:
			return offlineResult{Status: "empty"}, nil
		}
	})
	h.start()
	h.add("one.mp4")
	h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 1 && s.Jobs[0].Percent == 24 })
	h.add("two.mp4")
	pending := h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 2 })
	if len(started) != 1 {
		t.Fatal("second file started while first worker was busy")
	}
	before := time.Now().UnixMilli()
	close(release)
	h.wait(func(s offlineStatus) bool { return s.Jobs[0].Status == "empty" && s.Jobs[1].Status == "empty" })
	one, two := <-started, <-started
	if one.Name != "one.mp4" || two.Name != "two.mp4" || two.CompletedAt > before || two.CompletedAt <= one.CompletedAt {
		t.Fatalf("lost first readable time: %+v", pending)
	}
}

func TestOfflineQueueRevocationAndScopeSwitchDoNotFollowNewRoot(t *testing.T) {
	for _, change := range []string{"stop", "switch", "unbind"} {
		t.Run(change, func(t *testing.T) {
			h := newOfflineTest(t)
			stopped := make(chan struct{}, 1)
			var calls atomic.Int32
			worker := func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
				calls.Add(1)
				report("analyzing", 60)
				<-ctx.Done()
				stopped <- struct{}{}
				return offlineResult{}, ctx.Err()
			}
			h.launch(worker)
			h.start()
			h.add("active.mp4")
			h.wait(func(s offlineStatus) bool {
				return len(s.Jobs) == 1 && s.Jobs[0].Status == "analyzing" && s.Jobs[0].Percent == 60
			})
			if change == "switch" {
				newRoot := filepath.Join(t.TempDir(), "Recordings")
				if err := os.Mkdir(newRoot, 0700); err != nil {
					t.Fatal(err)
				}
				dir, err := h.scopes.Set(ScopeWatch, newRoot)
				if err != nil {
					t.Fatal(err)
				}
				h.broker.SetDir(dir)
				h.queue.ScopeChanged()
			} else if change == "unbind" {
				h.broker.SetDir("")
				h.queue.ScopeChanged()
				h.broker.SetDir(h.root)
				h.queue.ScopeChanged()
			} else if err := h.queue.Stop(offlineTestOrigin); err != nil {
				t.Fatal(err)
			}
			select {
			case <-stopped:
			case <-time.After(3 * time.Second):
				t.Fatal("worker was not cancelled")
			}
			s := h.queue.Status(offlineTestOrigin)
			if change == "switch" {
				if !s.Enabled || len(s.Jobs) != 0 || s.WatchRevision != 2 {
					t.Fatal("switch did not isolate the new directory", s)
				}
			} else if s.Enabled || change == "unbind" && s.Jobs[0].Status != "unavailable" || change == "stop" && s.Jobs[0].Status != "failed" {
				t.Fatalf("interrupted analysis was lost %+v", s)
			}
			h.launch(worker)
			if h.queue.Status(offlineTestOrigin).Enabled != (change == "switch") || calls.Load() != 1 {
				t.Fatal("revoked job restarted")
			}
		})
	}
}

func TestOfflineQueueManualRetryOfFailureOnly(t *testing.T) {
	h := newOfflineTest(t)
	var calls atomic.Int32
	h.launch(func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		if calls.Add(1) > 1 {
			return offlineResult{Status: "ready", Count: 1, Duration: 60}, nil
		}
		return offlineResult{}, errors.New("private source /Users/owner/secret-path")
	})
	h.start()
	h.add("retry-me.mp4")
	failed := h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 1 && s.Jobs[0].Status == "failed" }).Jobs[0]
	if failed.Error == "" || strings.Contains(failed.Error, "private") {
		t.Fatal("unsanitized or absent worker failure")
	}
	if h.queue.Retry("https://untrusted.invalid", failed.ID) == nil {
		t.Fatal("untrusted retry")
	}
	if err := h.queue.Retry("https://review.fpslocalcut.top", failed.ID); err != nil {
		t.Fatal(err)
	}
	review := h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 1 && s.Jobs[0].Status == "ready" }).Jobs[0]
	if failed.ID != review.ID || failed.CompletedAt != review.CompletedAt || h.queue.Retry(offlineTestOrigin, failed.ID) != nil || calls.Load() != 2 || h.queue.TrayStatus().Jobs[0].Status != "ready" {
		t.Fatal("replayed a successful analysis or changed recording identity")
	}
}

func TestOfflineQueueInterruptedAnalysisNeedsRetryAfterRestart(t *testing.T) {
	h := newOfflineTest(t)
	var calls atomic.Int32
	worker := func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		calls.Add(1)
		report("analyzing", 55)
		<-ctx.Done()
		return offlineResult{}, ctx.Err()
	}
	h.launch(worker)
	h.start()
	h.add("halfway.mp4")
	first := h.wait(func(s offlineStatus) bool {
		return len(s.Jobs) == 1 && s.Jobs[0].Status == "analyzing" && s.Jobs[0].Percent == 55
	}).Jobs[0]
	h.close()
	statePath := h.config + ".recordings.json"
	info, err := os.Lstat(statePath)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 4096 {
		t.Fatal("missing or excessive checkpoint", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		t.Fatal("queue checkpoint was readable outside the owner account")
	}
	if residue, err := filepath.Glob(filepath.Join(filepath.Dir(h.config), ".offline-*.tmp")); err != nil || len(residue) > 0 {
		t.Fatal("temporary queue file left behind", err)
	}
	h.launch(worker)
	s := h.queue.Status(offlineTestOrigin)
	if !s.Enabled || len(s.Jobs) != 1 || s.Jobs[0].ID != first.ID || s.Jobs[0].Status != "failed" {
		t.Fatalf("interrupted analysis was not retryable %+v", s)
	}
	h.close()
	if err := os.Rename(h.root, h.root+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(h.root, 0700); err != nil {
		t.Fatal(err)
	}
	h.add("other-folder.mp4")
	h.launch(worker)
	if h.queue.Status(offlineTestOrigin).Enabled || calls.Load() != 1 {
		t.Fatal("authorization followed a replaced directory")
	}
}

func TestOfflineQueueRechecksQueuedFileBeforeProcessing(t *testing.T) {
	h := newOfflineTest(t)
	var calls atomic.Int32
	release := make(chan struct{})
	h.launch(func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		calls.Add(1)
		select {
		case <-ctx.Done():
			return offlineResult{}, ctx.Err()
		case <-release:
			return offlineResult{Status: "empty"}, nil
		}
	})
	h.start()
	h.add("one.mp4")
	h.wait(func(s offlineStatus) bool { return calls.Load() == 1 })
	source := h.add("two.mp4")
	h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 2 })
	if err := os.Rename(source, source+".part"); err != nil {
		t.Fatal(err)
	}
	_ = os.Symlink(source+".part", source)
	close(release)
	h.wait(func(s offlineStatus) bool { return s.Jobs[1].Status == "unavailable" })
	if calls.Load() != 1 {
		t.Fatal("a removed or linked source reached the worker")
	}
}

func TestOfflineQueueTrayAccessIsLocalOnly(t *testing.T) {
	h := newOfflineTest(t)
	h.launch(func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		return offlineResult{Status: "empty"}, nil
	})
	h.start()
	for _, origin := range []string{"", "http://localhost:18935/path", "https://disallowed.invalid"} {
		if h.queue.Stop(origin) == nil {
			t.Fatal("web stop bypassed queue owner")
		}
		s := h.queue.Status(origin)
		payload, _ := json.Marshal(s)
		if s.Enabled || !s.Locked || len(s.Jobs) > 0 || bytes.Contains(payload, []byte("folder")) {
			t.Fatalf("held directory not isolated: %s", payload)
		}
	}
	tray := h.queue.TrayStatus()
	if !tray.Enabled || tray.Locked || tray.Folder != filepath.Base(h.root) {
		t.Fatal("tray could not manage the active directory")
	}
	if err := h.queue.TrayStop(); err != nil || h.queue.TrayStatus().Enabled || h.queue.Status(offlineTestOrigin).Enabled {
		t.Fatal("tray stop did not revoke", err)
	}
}

func TestOfflineQueueRejectsBadCheckpoint(t *testing.T) {
	worker := func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		t.Error("invalid queue launched a worker")
		return offlineResult{}, ctx.Err()
	}
	t.Run("unwritable", func(t *testing.T) {
		h := newOfflineTest(t)
		path := h.config + ".recordings.json"
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		h.launch(worker)
		if err := h.queue.Start(offlineTestOrigin); err == nil || h.queue.Status(offlineTestOrigin).Enabled {
			t.Fatal("non-durable consent accepted")
		}
		if info, err := os.Stat(path); err != nil || !info.IsDir() {
			t.Fatal("unexpected content at queue path was deleted")
		}
	})
	t.Run("duplicate", func(t *testing.T) {
		h := newOfflineTest(t)
		h.add("old.mp4")
		h.launch(worker)
		h.start()
		h.close()
		path := h.config + ".recordings.json"
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var state offlineState
		if err := json.Unmarshal(raw, &state); err != nil {
			t.Fatal(err)
		}
		if len(state.Jobs) != 1 {
			t.Fatal("missing history")
		}
		state.Jobs = append(state.Jobs, state.Jobs[0])
		raw, err = json.Marshal(state)
		if err != nil || os.WriteFile(path, raw, 0600) != nil {
			t.Fatal("unable to write bad checkpoint")
		}
		h.launch(worker)
		if s := h.queue.Status(offlineTestOrigin); s.Enabled || s.Error == "" || len(s.Jobs) > 0 {
			t.Fatal("corrupt queue was restored", s)
		}
	})
}

func TestOfflineQueueWaitsForStableMetadata(t *testing.T) {
	h := newOfflineTest(t)
	seen := make(chan offlineInput, 3)
	h.launch(func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		seen <- input
		return offlineResult{Status: "empty"}, nil
	})
	h.start()
	source := h.add("changing.mp4")
	h.wait(func(offlineStatus) bool {
		files := h.broker.Snapshot().Files
		return len(files) > 0 && files[0].Ready
	})
	updated := time.Now().Add(-time.Hour)
	if err := os.Chtimes(source, updated, updated); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 1 && s.Jobs[0].Status == "empty" })
	if len(seen) != 1 || (<-seen).ModTimeMs != info.ModTime().UnixMilli() {
		t.Fatal("started before recording was stable")
	}
}

func TestOfflineQueueWillNotCutAChangedSource(t *testing.T) {
	h := newOfflineTest(t)
	allowCut := make(chan struct{})
	var wrote atomic.Bool
	h.launch(func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		report("analyzing", 30)
		select {
		case <-allowCut:
		case <-ctx.Done():
			return offlineResult{}, ctx.Err()
		}
		report("cutting", 60)
		if err := ctx.Err(); err != nil {
			return offlineResult{}, err
		}
		wrote.Store(true)
		return offlineResult{Status: "ready", Count: 1}, nil
	})
	h.start()
	source := h.add("changing.mp4")
	h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 1 && s.Jobs[0].Percent == 30 })
	if err := os.Rename(source, source+".part"); err != nil {
		t.Fatal(err)
	}
	close(allowCut)
	s := h.wait(func(s offlineStatus) bool { return s.Jobs[0].Status != "analyzing" && s.Jobs[0].Status != "cutting" })
	if !s.Enabled || s.Jobs[0].Status != "unavailable" || wrote.Load() {
		t.Fatal("queue did not reject a source removed during analysis", s)
	}
}

func TestOfflineQueueUnfinishedVersionWaitsForNextWrite(t *testing.T) {
	h := newOfflineTest(t)
	var calls atomic.Int32
	worker := func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		if calls.Add(1) == 1 {
			return offlineResult{Status: "pending"}, nil
		}
		return offlineResult{Status: "empty"}, nil
	}
	h.launch(worker)
	h.start()
	source := h.add("still-recording.mp4")
	pending := h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 1 && s.Jobs[0].Status == "pending" }).Jobs[0]
	if pending.Count != 0 || pending.Error == "" {
		t.Fatal("an unfinished recording was saved")
	}
	h.launch(worker)
	if s := h.queue.Status(offlineTestOrigin); len(s.Jobs) != 1 || s.Jobs[0].Status != "pending" || calls.Load() != 1 {
		t.Fatal("an unchanged version was retried after restart", s)
	}
	modified := time.Now().Add(-time.Hour)
	if err := os.Chtimes(source, modified, modified); err != nil {
		t.Fatal(err)
	}
	final := h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 1 && s.Jobs[0].Status == "empty" }).Jobs[0]
	if calls.Load() != 2 || final.ID == pending.ID || final.CompletedAt <= pending.CompletedAt || final.Error != "" {
		t.Fatal("a newer version was lost, duplicated or incorrectly timestamped", final)
	}
}

func TestOfflineQueueRejectsSameMetadataReplacementAcrossRestart(t *testing.T) {
	h := newOfflineTest(t)
	h.launch(func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		report("analyzing", 15)
		<-ctx.Done()
		return offlineResult{}, ctx.Err()
	})
	h.start()
	h.add("busy.mp4")
	h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 1 && s.Jobs[0].Percent == 15 })
	source := h.add("queued.mp4")
	h.wait(func(s offlineStatus) bool { return len(s.Jobs) == 2 && s.Jobs[1].Status == "queued" })
	h.close()
	before, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(source, source+".part"); err != nil {
		t.Fatal(err)
	}
	h.add("queued.mp4")
	if err := os.Chtimes(source, before.ModTime(), before.ModTime()); err != nil {
		t.Fatal(err)
	}
	saved, err := os.Stat(source + ".part")
	if err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(source)
	if err != nil || before.Size() != after.Size() || before.ModTime().UnixMilli() != after.ModTime().UnixMilli() || os.SameFile(saved, after) {
		t.Fatal("test requires a replacement with matching size and timestamp", err)
	}
	var calls atomic.Int32
	h.launch(func(ctx context.Context, input offlineInput, report func(string, int)) (offlineResult, error) {
		calls.Add(1)
		return offlineResult{Status: "empty"}, nil
	})
	s := h.wait(func(s offlineStatus) bool {
		return len(s.Jobs) == 2 && s.Jobs[1].Status != "queued" && s.Jobs[1].Status != "analyzing"
	})
	if !s.Enabled || s.Jobs[0].Status != "failed" || s.Jobs[1].Status != "unavailable" || calls.Load() != 0 {
		t.Fatal("interrupted analysis or a swapped input was processed", s)
	}
}
