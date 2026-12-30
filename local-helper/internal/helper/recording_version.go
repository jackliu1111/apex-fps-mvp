package helper

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
)

const sampleBytes = 64 << 10

var errRecordingUnavailable = errors.New("原录像不可用")

func recordingSample(f *os.File, size int64) (string, error) {
	if size <= 0 {
		return "", errRecordingUnavailable
	}
	buf := make([]byte, min(size, sampleBytes))
	h := sha256.New()
	tail := size - int64(len(buf))
	var prev int64 = -1
	for _, off := range []int64{0, tail / 2, tail} {
		if off == prev {
			continue
		}
		if _, err := f.ReadAt(buf, off); err != nil {
			return "", err
		}
		h.Write(buf)
		prev = off
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func recordingID(grant watchGrant, sourceID string, size, modified int64, sample string) string {
	digest := sha256.Sum256([]byte(fmt.Sprintf("%d\x00%s\x00%s\x00%s", grant.Revision, grant.RootID, offlineVersion(sourceID, size, modified), sample)))
	return hex.EncodeToString(digest[:16])
}

func (in offlineInput) authorized() bool {
	if in.scopes == nil || in.WatchRevision == 0 || in.ctx != nil && in.ctx.Err() != nil {
		return false
	}
	dir, grant := in.scopes.watchDirectory()
	return dir == in.Root && grant.RootID == in.RootID && grant.Revision == in.WatchRevision
}

// Validate the same file descriptor used for the requested range.
func (in offlineInput) openRecording() (*os.File, error) {
	if !in.authorized() || in.SourceID == "" || in.Sample == "" {
		return nil, errRecordingUnavailable
	}
	f, source, sample, err := openRecordingVersion(in.Root, in.RootID, in.FileEntry)
	if err != nil {
		return nil, errRecordingUnavailable
	}
	if source != in.SourceID || sample != in.Sample || !in.authorized() {
		f.Close()
		return nil, errRecordingUnavailable
	}
	return f, nil
}

func (in offlineInput) Valid() bool {
	f, err := in.openRecording()
	if err != nil {
		return false
	}
	f.Close()
	return true
}

func openRecordingVersion(root, rootID string, e FileEntry) (*os.File, string, string, error) {
	if !offlineCandidate(e) || e.Size <= 0 || rootID == "" || recordingDirectoryID(root) != rootID {
		return nil, "", "", errRecordingUnavailable
	}
	if canonical, err := ResolveDirectory(root); err != nil || canonical != root {
		return nil, "", "", errRecordingUnavailable
	}
	full, _, before, err := ResolveScopedRelFile(root, EncodeRelPathToken(e.RelPath))
	if err != nil || before.Size() != e.Size || before.ModTime().UnixMilli() != e.ModTimeMs {
		return nil, "", "", errRecordingUnavailable
	}
	f, err := openReadShared(full)
	if err != nil {
		return nil, "", "", errRecordingUnavailable
	}
	opened, err := f.Stat()
	if err != nil || !os.SameFile(before, opened) || !opened.Mode().IsRegular() {
		f.Close()
		return nil, "", "", errRecordingUnavailable
	}
	source := offlineFileID(f)
	sample, err := recordingSample(f, e.Size)
	after, statErr := f.Stat()
	if source == "" || err != nil || statErr != nil || after.Size() != before.Size() || !after.ModTime().Equal(before.ModTime()) {
		f.Close()
		return nil, "", "", errRecordingUnavailable
	}
	return f, source, sample, nil
}

func newRecording(root string, grant watchGrant, e FileEntry, completedAt int64) (*offlineRecord, error) {
	f, source, sample, err := openRecordingVersion(root, grant.RootID, e)
	if err != nil {
		return nil, err
	}
	f.Close()
	id := recordingID(grant, source, e.Size, e.ModTimeMs, sample)
	return &offlineRecord{
		offlineJob: offlineJob{ID: id, Name: e.Name, CompletedAt: completedAt, Size: e.Size, ModTimeMs: e.ModTimeMs, Status: "unanalyzed"},
		Path:       e.RelPath, SourceID: source, Sample: sample,
	}, nil
}
