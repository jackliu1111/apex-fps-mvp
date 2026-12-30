package helper

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
)

const (
	maxAnalysisBytes = 50_000
	maxAnalysisBody  = 2 << 20
)

var errAnalysisRecord = errors.New("分析记录不可用，请重试")

type analysisRange struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

type analysisTrack struct {
	Codec string `json:"codec"`
}

type analysisSummary struct {
	Duration       float64         `json:"duration"`
	Origin         float64         `json:"origin"`
	AnalysisTrack  int             `json:"analysisAudioTrackIndex"`
	OutputTrack    int             `json:"outputAudioTrackIndex"`
	Tracks         []analysisTrack `json:"tracks"`
	AudioOffset    float64         `json:"audioOffset"`
	AudioDuration  float64         `json:"audioDuration"`
	Model          string          `json:"model"`
	Threshold      float64         `json:"threshold"`
	Strategy       string          `json:"strategy"`
	RawCandidates  []analysisRange `json:"rawCandidates"`
	RoomCandidates []analysisRange `json:"roomCandidates"`
	Waveform       []float64       `json:"waveform"`
	Gunshot        []float64       `json:"gunshot"`
}

func parseAnalysis(r io.Reader) (*analysisSummary, error) {
	s := analysisSummary{Origin: math.NaN(), AudioOffset: math.NaN(), AnalysisTrack: -1, OutputTrack: -1}
	d := json.NewDecoder(r)
	d.DisallowUnknownFields()
	if d.Decode(&s) != nil || d.Decode(new(any)) != io.EOF || math.IsNaN(s.Origin) || math.IsNaN(s.AudioOffset) ||
		s.Duration <= 0 || s.AudioDuration <= 0 || s.Model != "efficientsed" || s.Strategy != "room-cut-v3" || s.Threshold != 0.2 ||
		s.AnalysisTrack < 0 || s.AnalysisTrack >= len(s.Tracks) || s.OutputTrack < 0 || s.OutputTrack >= len(s.Tracks) ||
		len(s.Waveform) == 0 || len(s.Waveform) > 2000 || len(s.Gunshot) != len(s.Waveform) ||
		s.RawCandidates == nil || s.RoomCandidates == nil || (len(s.RawCandidates) == 0) != (len(s.RoomCandidates) == 0) {
		return nil, errAnalysisRecord
	}
	for _, track := range s.Tracks {
		if len(track.Codec) > 32 {
			return nil, errAnalysisRecord
		}
	}
	for _, peaks := range [][]float64{s.Waveform, s.Gunshot} {
		for _, value := range peaks {
			if value < 0 || value > 1 {
				return nil, errAnalysisRecord
			}
		}
	}
	for _, clips := range [][]analysisRange{s.RawCandidates, s.RoomCandidates} {
		last := 0.0
		for _, clip := range clips {
			if clip.Start < last || clip.End <= clip.Start || clip.End > s.Duration {
				return nil, errAnalysisRecord
			}
			last = clip.End
		}
	}
	return &s, nil
}

func (s *analysisSummary) result() offlineResult {
	result := offlineResult{Status: "ready", Count: len(s.RawCandidates), RoomCount: len(s.RoomCandidates), Duration: s.Duration}
	if result.Count == 0 {
		result.Status = "empty"
	}
	return result
}

type analysisSource struct {
	RecordingID   string `json:"recordingId"`
	WatchRevision uint64 `json:"watchRevision"`
	RootID        string `json:"rootId"`
	SourceID      string `json:"sourceId"`
	RelPath       string `json:"relPath"`
	Size          int64  `json:"size"`
	ModTimeMs     int64  `json:"modTimeMs"`
	Sample        string `json:"sample"`
}

func (in offlineInput) analysisSource() analysisSource {
	return analysisSource{in.ID, in.WatchRevision, in.RootID, in.SourceID, in.RelPath, in.Size, in.ModTimeMs, in.Sample}
}

type analysisRecord struct {
	Source  analysisSource  `json:"source"`
	Digest  string          `json:"sha256"`
	Summary json.RawMessage `json:"analysis,omitempty"`
	Gzip    []byte          `json:"gzip,omitempty"`
}

func encodeAnalysis(in offlineInput, s *analysisSummary) ([]byte, error) {
	summary, err := json.Marshal(s)
	if err != nil || len(summary) > maxAnalysisBody {
		return nil, errAnalysisRecord
	}
	hash := sha256.Sum256(summary)
	rec := analysisRecord{Source: in.analysisSource(), Digest: hex.EncodeToString(hash[:]), Summary: summary}
	raw, err := json.Marshal(rec)
	if err != nil || len(raw) <= maxAnalysisBytes {
		return raw, err
	}
	// Dense recordings must keep every interval and its original precision.
	var compressed bytes.Buffer
	z := gzip.NewWriter(&compressed)
	if _, err := z.Write(summary); err != nil {
		return nil, err
	}
	if err := z.Close(); err != nil {
		return nil, err
	}
	rec.Summary, rec.Gzip = nil, compressed.Bytes()
	raw, err = json.Marshal(rec)
	if len(raw) > maxAnalysisBytes {
		return nil, errAnalysisRecord
	}
	return raw, err
}

func (in offlineInput) analysisPath() string {
	return filepath.Join(in.scopes.configPath+".analysis", in.ID+".json")
}

func saveAnalysis(ctx context.Context, in offlineInput, summary *analysisSummary) error {
	raw, err := encodeAnalysis(in, summary)
	if err != nil {
		return err
	}
	path := in.analysisPath()
	dir := filepath.Dir(path)
	if err := os.Mkdir(dir, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return errAnalysisRecord
	}
	tmp, err := os.CreateTemp(dir, ".analysis-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.Write(raw); err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	current, err := os.Lstat(dir)
	if err != nil || !os.SameFile(info, current) || ctx.Err() != nil || !in.Valid() {
		return errRecordingUnavailable
	}
	return atomicReplace(tmp.Name(), path)
}

func loadAnalysis(in offlineInput) (*analysisSummary, error) {
	path := in.analysisPath()
	if dir, err := os.Lstat(filepath.Dir(path)); err != nil || !dir.IsDir() {
		return nil, errAnalysisRecord
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxAnalysisBytes {
		return nil, errAnalysisRecord
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if opened, err := f.Stat(); err != nil || !os.SameFile(info, opened) {
		return nil, errAnalysisRecord
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxAnalysisBytes+1))
	var rec analysisRecord
	if err != nil || len(raw) > maxAnalysisBytes || json.Unmarshal(raw, &rec) != nil || rec.Source != in.analysisSource() || (rec.Gzip == nil) == (rec.Summary == nil) {
		return nil, errAnalysisRecord
	}
	if rec.Gzip != nil {
		z, err := gzip.NewReader(bytes.NewReader(rec.Gzip))
		if err != nil {
			return nil, err
		}
		defer z.Close()
		rec.Summary, err = io.ReadAll(io.LimitReader(z, maxAnalysisBody+1))
		if err != nil || len(rec.Summary) > maxAnalysisBody {
			return nil, errAnalysisRecord
		}
	}
	hash := sha256.Sum256(rec.Summary)
	if rec.Digest != hex.EncodeToString(hash[:]) {
		return nil, errAnalysisRecord
	}
	return parseAnalysis(bytes.NewReader(rec.Summary))
}

func (r *offlineRecord) missingAnalysis() {
	r.Status, r.Error, r.Percent, r.Count, r.RoomCount, r.Duration = "failed", errAnalysisRecord.Error(), 0, 0, 0, 0
}

func (q *offlineQueue) restoreAnalysis() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.state.Enabled {
		return
	}
	changed := false
	for _, r := range q.state.Jobs {
		if r.Status != "ready" && r.Status != "empty" && r.Status != "failed" {
			continue
		}
		summary, err := loadAnalysis(q.inputLocked(r))
		if err != nil {
			if r.Status != "failed" {
				r.missingAnalysis()
				changed = true
			}
			continue
		}
		// The record can be complete even when the process exited before updating the queue.
		result := summary.result()
		if r.Status != result.Status || r.Count != result.Count || r.RoomCount != result.RoomCount || r.Duration != result.Duration || r.Percent != 100 {
			r.analyzed(result)
			changed = true
		}
	}
	if changed {
		q.saveLocked()
	}
}

func (s *Server) handleRecordingAnalysis(w http.ResponseWriter, r *http.Request) {
	in, ok := s.requestRecording(w, r)
	if !ok {
		return
	}
	summary, err := loadAnalysis(in)
	if err != nil {
		q := s.offline
		q.mu.Lock()
		if !q.closed && q.state.Revision == in.WatchRevision {
			for _, job := range q.state.Jobs {
				if job.ID != in.ID || job.Status != "ready" && job.Status != "empty" {
					continue
				}
				// The worker can publish a result between the first read and the queue transition.
				summary, err = loadAnalysis(in)
				if err != nil {
					job.missingAnalysis()
					q.saveLocked()
				}
				break
			}
		}
		q.mu.Unlock()
	}
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]string{"error": errAnalysisRecord.Error()})
		return
	}
	if !in.Valid() {
		s.offline.unavailable(in)
		writeJSON(w, http.StatusConflict, map[string]string{"error": errRecordingUnavailable.Error()})
		return
	}
	writeJSON(w, http.StatusOK, summary)
}
