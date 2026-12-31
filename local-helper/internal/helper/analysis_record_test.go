package helper

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestAnalysisRecordDenseAndEmpty(t *testing.T) {
	_, in := testInput(t)
	input := testSummary()
	input.RawCandidates = []analysisRange{}
	input.RoomCandidates = []analysisRange{}
	input.Duration = 31_000
	input.AudioDuration = 31_000
	input.Origin = 42.375
	input.AudioOffset = -0.05
	input.Waveform = make([]float64, 2000)
	input.Gunshot = make([]float64, 2000)
	if err := saveAnalysis(context.Background(), in, &input); err != nil {
		t.Fatal(err)
	}
	session := &Server{}
	got, err := session.runOfflineAnalysis(context.Background(), in, func(string, int) { t.Fatal("repeated inference on empty result") })
	if err != nil || got.Status != "empty" || got.Count != 0 || got.Duration != input.Duration {
		t.Fatal(got, err)
	}
	for i := 0; i < 760; i++ {
		c := analysisRange{Start: float64(i)*40 + 0.125, End: float64(i)*40 + 10.875}
		input.RawCandidates = append(input.RawCandidates, c)
		input.RoomCandidates = append(input.RoomCandidates, c)
	}
	if err := saveAnalysis(context.Background(), in, &input); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(in.analysisPath())
	if err != nil || len(data) > 50_000 {
		t.Fatal("record exceeds budget", len(data), err)
	}
	recovered, err := loadAnalysis(in)
	if err != nil || !reflect.DeepEqual(*recovered, input) {
		t.Fatal("changed dense analysis", err)
	}
	t.Logf("760 intervals per candidate list, 2000 peaks each, record %d bytes", len(data))
	got, err = session.runOfflineAnalysis(context.Background(), in, func(string, int) { t.Fatal("repeated inference on ready result") })
	if err != nil || got.Status != "ready" || got.Count != 760 || got.Duration != input.Duration {
		t.Fatal(got, err)
	}
}

func TestAnalysisRecordInterruptedCommitAndSourceChange(t *testing.T) {
	h, in := testInput(t)
	facts := testSummary()
	if err := saveAnalysis(context.Background(), in, &facts); err != nil {
		t.Fatal(err)
	}
	path := in.analysisPath()
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	facts.Duration = 61
	if err := saveAnalysis(ctx, in, &facts); err == nil {
		t.Fatal("committed interrupted record")
	}
	data, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(data, before) {
		t.Fatal("overwrote previous complete record", err)
	}
	if files, err := os.ReadDir(filepath.Dir(path)); err != nil || len(files) != 1 {
		t.Fatal("temporary result not cleaned", err)
	}
	if err := os.Rename(filepath.Join(in.Root, in.RelPath), filepath.Join(h.root, "renamed.mp4")); err != nil {
		t.Fatal(err)
	}
	if err := saveAnalysis(context.Background(), in, &facts); !errors.Is(err, errRecordingUnavailable) {
		t.Fatal("committed after move", err)
	}
	if data, err := os.ReadFile(path); err != nil || !bytes.Equal(data, before) {
		t.Fatal("prior record changed after source vanished", err)
	}
}

func TestAnalysisRecordRejectsInvalidWorkerData(t *testing.T) {
	input := testSummary()
	input.Gunshot = make([]float64, 2001)
	input.Waveform = make([]float64, 2001)
	data, _ := json.Marshal(input)
	if _, err := parseAnalysis(bytes.NewReader(data)); err == nil {
		t.Fatal("accepted oversized summary")
	}
	input = testSummary()
	input.Tracks = []analysisTrack{{Codec: "aac"}, {Codec: "opus"}}
	input.OutputTrack = 1
	input.AudioOffset = 0.1
	input.Origin = 450
	data, _ = json.Marshal(input)
	summary, err := parseAnalysis(bytes.NewReader(data))
	if err != nil || !reflect.DeepEqual(*summary, input) {
		t.Fatal("lost track metadata", err)
	}
}

func TestAnalysisRecordRecoverCommitBeforeQueueUpdate(t *testing.T) {
	h, in := testInput(t)
	record := testSummary()
	if err := saveAnalysis(context.Background(), in, &record); err != nil {
		t.Fatal(err)
	}
	h.close()
	h.launch(func(context.Context, offlineInput, func(string, int)) (offlineResult, error) {
		return offlineResult{}, errors.New("interrupted")
	})
	if err := h.queue.enqueue(in.ID, in.WatchRevision, false); err != nil {
		t.Fatal(err)
	}
	h.wait(func(st offlineStatus) bool { return st.Jobs[0].Status == "failed" })
	h.close()
	open := func() *Server {
		t.Helper()
		s, err := NewServer(Config{ConfigPath: h.config, Token: "tok-143"})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(s.Close)
		return s
	}
	s := open()
	path := sourceURL(in, "analysis")
	check := func(status string) {
		t.Helper()
		state := s.offline.TrayStatus()
		if len(state.Jobs) != 1 || state.Jobs[0].Status != status {
			t.Fatalf("want %s got %+v", status, state)
		}
	}
	check("ready")
	for _, origin := range []string{"https://www.fpslocalcut.top", "https://review.fpslocalcut.top"} {
		rec := doReq(t, s.Handler(), "GET", path, nil, map[string]string{"Origin": origin})
		var actual analysisSummary
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &actual) != nil || !reflect.DeepEqual(record, actual) || strings.Contains(rec.Body.String(), in.Root) || strings.Contains(rec.Body.String(), in.Sample) {
			t.Fatal("incomplete analysis or leaked private evidence", rec.Code)
		}
	}
	if code := doReq(t, s.Handler(), "GET", path, nil, map[string]string{"Origin": "https://untrusted.invalid"}).Code; code != 403 {
		t.Fatal("foreign origin", code)
	}
	if code := doReq(t, s.Handler(), "GET", path+"0", nil, nil).Code; code != 409 {
		t.Fatal("old revision", code)
	}
	data, err := os.ReadFile(in.analysisPath())
	if err != nil {
		t.Fatal(err)
	}
	tampered := bytes.Replace(data, []byte("11.84"), []byte("10.81"), 1)
	if err := os.WriteFile(in.analysisPath(), tampered, 0600); err != nil {
		t.Fatal(err)
	}
	if doReq(t, s.Handler(), "GET", path, nil, nil).Code != 409 {
		t.Fatal("used altered record")
	}
	check("failed")
	s.Close()
	if err := os.WriteFile(in.analysisPath(), data, 0600); err != nil {
		t.Fatal(err)
	}
	s = open()
	check("ready")
	s.Close()
	if err := os.Remove(in.analysisPath()); err != nil {
		t.Fatal(err)
	}
	s = open()
	check("failed")
}
