package helper

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// This opt-in check opens only the specified long recording. It never registers a watcher.
func TestRealRecordingVersion(t *testing.T) {
	name := os.Getenv("APEX_REAL_RECORDING")
	if name == "" {
		t.Skip("set APEX_REAL_RECORDING to a Tier 3 recording")
	}
	info, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	root, err := ResolveDirectory(filepath.Dir(name))
	if err != nil {
		t.Fatal(err)
	}
	grant := watchGrant{Revision: 1, RootID: recordingDirectoryID(root)}
	src := FileEntry{Name: info.Name(), RelPath: info.Name(), Size: info.Size(), ModTimeMs: info.ModTime().UnixMilli(), Ready: true}
	start := time.Now()
	first, err := newRecording(root, grant, src, src.ModTimeMs)
	if err != nil {
		t.Fatal(err)
	}
	elapsed := time.Since(start)
	start = time.Now()
	second, err := newRecording(root, grant, src, src.ModTimeMs)
	if err != nil || first.ID != second.ID || first.Sample != second.Sample || len(first.Sample) != 64 {
		t.Fatalf("unstable recording identity, error %v", err)
	}
	t.Logf("size=%d sampled=%d first=%s repeat=%s stable=true", info.Size(), 3*sampleBytes, elapsed, time.Since(start))
}
