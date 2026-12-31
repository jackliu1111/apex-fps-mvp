package helper

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const workerTestHost = "127.0.0.1:18794"

type workerClient struct {
	*testing.T
	job     *offlineSession
	handler http.Handler
	token   string
	cancel  context.CancelFunc
}

func testInput(t *testing.T) (*offlineTest, offlineInput) {
	t.Helper()
	h := newOfflineTest(t)
	h.add("games/match.mp4")
	h.launch(offlineNeverRun(t))
	status := h.queue.TrayStatus()
	if len(status.Jobs) != 1 {
		t.Fatal(status)
	}
	in, err := h.queue.Recording(status.Jobs[0].ID, status.WatchRevision)
	if err != nil {
		t.Fatal(err)
	}
	return h, in
}

func newWorkerClient(t *testing.T, in offlineInput) *workerClient {
	t.Helper()
	ctx, cancel := context.WithCancel(in.ctx)
	t.Cleanup(cancel)
	j, err := newOfflineSession(ctx, in, func(string, int) {})
	if err != nil {
		t.Fatal(err)
	}
	c := &workerClient{T: t, job: j, handler: j.handler(workerTestHost), cancel: cancel}
	key := j.key
	headers := map[string]string{"X-Offline-Key": key}
	reply := c.request("POST", "/begin", nil, headers)
	var boot struct {
		Job           offlineJob
		WatchRevision uint64
		Token         string
	}
	if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &boot) != nil || boot.Job.ID != in.ID || boot.Job.Name != in.Name || boot.Job.Size != in.Size || boot.WatchRevision != in.WatchRevision || boot.Token == "" || boot.Token == key ||
		strings.Contains(reply.Body.String(), in.Root) || strings.Contains(reply.Body.String(), in.RelPath) || strings.Contains(reply.Body.String(), in.Token) {
		t.Fatal("unexpected worker credentials or recording scope")
	}
	c.token = boot.Token
	if c.request("POST", "/begin", nil, headers).Code != 403 {
		t.Fatal("reused launch key")
	}
	return c
}

func (c *workerClient) request(method, path string, body []byte, headers map[string]string) *httptest.ResponseRecorder {
	c.Helper()
	h := map[string]string{"Origin": "http://" + workerTestHost, "X-Helper-Token": c.token}
	for k, v := range headers {
		h[k] = v
	}
	return doReq(c.T, c.handler, method, path, body, h)
}

func sourceURL(in offlineInput, kind string) string {
	return "/local-api/recordings/" + in.ID + "/" + kind + "?watchRevision=" + strconv.FormatUint(in.WatchRevision, 10)
}

func testSummary() analysisSummary {
	return analysisSummary{
		Duration: 60, Origin: 0, Tracks: []analysisTrack{{"aac"}}, AudioDuration: 60,
		Model: "efficientsed", Threshold: 0.2, Strategy: "room-cut-v3",
		RawCandidates: []analysisRange{{11.84, 33.84}}, RoomCandidates: []analysisRange{{11.84, 33.84}},
		Waveform: []float64{1, 0.4}, Gunshot: []float64{0, 0.478},
	}
}

func TestOfflineSessionConfinedToVersion(t *testing.T) {
	_, in := testInput(t)
	c := newWorkerClient(t, in)
	target := sourceURL(in, "source")
	data, err := os.ReadFile(filepath.Join(in.Root, in.RelPath))
	if err != nil {
		t.Fatal(err)
	}
	rec := c.request("GET", target, nil, map[string]string{"Range": "bytes=7-17"})
	if rec.Code != http.StatusPartialContent || !bytes.Equal(rec.Body.Bytes(), data[7:18]) {
		t.Fatal("bad range", rec.Code)
	}
	for _, headers := range []map[string]string{{"X-Helper-Token": ""}, {"X-Helper-Token": "tok-143"}, {"Origin": offlineTestOrigin}} {
		if c.request("GET", target, nil, headers).Code < 400 {
			t.Fatal("escaped worker credential")
		}
	}
	for _, path := range []string{strings.Replace(target, in.ID, "someone-else", 1), target + "0", target + "&watchRevision=1", "/local-api/files", "/local-api/files/" + in.Token} {
		if c.request("GET", path, nil, nil).Code < 400 {
			t.Fatal("escaped worker input", path)
		}
	}
	for _, path := range []string{"/local-api/room-uploads", "/local-api/pair/auto", "/local-api/pick-dir", "/local-api/room-auto-cut/open", "/local-api/writes", "/local-api/recordings"} {
		if c.request("POST", path, nil, nil).Code != 404 {
			t.Fatal("worker has write or pairing capability", path)
		}
	}
	c.cancel()
	if c.request("GET", target, nil, nil).Code != 403 {
		t.Fatal("cancelled job read original")
	}
}

func TestOfflineSessionSeparateProgressAndResult(t *testing.T) {
	_, in := testInput(t)
	c := newWorkerClient(t, in)
	for _, body := range []string{`{"stage":"ready","count":1}`, `{"stage":"done","count":1}`, `{"stage":"cutting","percent":0}`, `{"stage":"analyzing","percent":-1}`, `{"stage":"empty"}`, `{"stage":"analyzing","waveform":[1]}`} {
		if c.request("POST", "/progress", []byte(body), nil).Code != 400 {
			t.Fatal("accepted invalid progress", body)
		}
	}
	if c.request("POST", "/progress", []byte(`{"stage":"analyzing","percent":55}`), nil).Code != 204 {
		t.Fatal("valid progress refused")
	}
	valid, _ := json.Marshal(testSummary())
	for _, body := range []string{
		strings.Replace(string(valid), "{", `{"pass":"should-not-be-stored",`, 1),
		strings.Replace(string(valid), "{", `{"selected":[1],`, 1),
		strings.Replace(string(valid), "11.84", "-1", 1),
		strings.Replace(string(valid), "33.84", "60.1", 1),
		strings.Replace(string(valid), `"outputAudioTrackIndex":0`, `"outputAudioTrackIndex":3`, 1),
		strings.Replace(string(valid), `"waveform":[1,0.4]`, `"waveform":[1,1.5]`, 1),
		string(valid) + "{}",
	} {
		if c.request("POST", "/result", []byte(body), nil).Code != 400 {
			t.Fatal("invalid analysis accepted")
		}
	}
	if _, err := os.Stat(in.analysisPath()); !os.IsNotExist(err) {
		t.Fatal("published partial or invalid result")
	}
	if c.request("POST", "/result", valid, nil).Code != 204 {
		t.Fatal("valid summary refused")
	}
	if c.request("POST", "/result", valid, nil).Code != 409 {
		t.Fatal("result replaced")
	}
	if c.request("POST", "/progress", []byte(`{"stage":"failed"}`), nil).Code != 409 {
		t.Fatal("replaced successful terminal result")
	}
	select {
	case result := <-c.job.done:
		if result.Status != "ready" || result.Count != 1 || result.Duration != 60 {
			t.Fatal(result)
		}
	default:
		t.Fatal("result never reached queue")
	}
	for _, path := range []string{in.Root, filepath.Join(in.Root, "games")} {
		if entries, err := os.ReadDir(path); err != nil || len(entries) != 1 {
			t.Fatal("wrote to read-only scope", entries, err)
		}
	}
	data, err := os.ReadFile(in.analysisPath())
	if err != nil || len(data) > 50_000 || bytes.Contains(data, []byte(c.token)) || bytes.Contains(data, []byte(in.Root)) || !bytes.Contains(data, []byte(in.Sample)) {
		t.Fatal("unexpected record", len(data), err)
	}
}

func TestOfflineSessionDeclinesReplacedRecording(t *testing.T) {
	_, in := testInput(t)
	c := newWorkerClient(t, in)
	src := filepath.Join(in.Root, in.RelPath)
	info, err := os.Stat(src)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(src, src+".old"); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(src, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Chtimes(src, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if c.request("GET", sourceURL(in, "source"), nil, nil).Code < 400 {
		t.Fatal("read replacement")
	}
	valid, _ := json.Marshal(testSummary())
	if c.request("POST", "/result", valid, nil).Code != 409 {
		t.Fatal("committed against replacement")
	}
	if _, err := os.Stat(in.analysisPath()); !os.IsNotExist(err) {
		t.Fatal("committed against replacement")
	}
}
