package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type receivedClip struct {
	HasSource   bool               `json:"hasSource"`
	Interrupted bool               `json:"interrupted"`
	CloudPurged bool               `json:"cloudPurged"`
	CloudGen    uint64             `json:"cloudGen"`
	ID          string             `json:"id"`
	Uploader    string             `json:"uploader"`
	ChunkSize   int64              `json:"chunkSize"`
	Ready       []bool             `json:"ready"`
	Progress    map[string]float64 `json:"progress"`
}

type receivedClips struct {
	Type       string         `json:"type"`
	ClipID     string         `json:"clipId"`
	Index      int            `json:"index"`
	Clips      []receivedClip `json:"clips"`
	ActiveClip string         `json:"activeClip"`
}

func clipRequest(t *testing.T, f *fixture, method, path, token string, body []byte, want int) []byte {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, f.url+path, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != want {
		t.Fatalf("%s %s: got %d (%s), want %d", method, path, resp.StatusCode, data, want)
	}
	return data
}

func addClip(t *testing.T, f *fixture, a admission, size int64, name string) receivedClip {
	t.Helper()
	fields := map[string]any{"name": name, "size": size, "duration": 2.5, "width": 1920, "height": 1080}
	body, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	data := clipRequest(t, f, "POST", "/api/rooms/"+a.Room+"/clips", a.Token, body, 201)
	var clip receivedClip
	if err := json.Unmarshal(data, &clip); err != nil {
		t.Fatal(err)
	}
	if clip.ID == "" || clip.Uploader != a.Member {
		t.Fatalf("invalid registration: %s", data)
	}
	return clip
}

func readClips(t *testing.T, conn *websocket.Conn, match func(receivedClips) bool) receivedClips {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	for {
		var state receivedClips
		if err := wsjson.Read(ctx, conn, &state); err != nil {
			t.Fatal(err)
		}
		if match(state) {
			return state
		}
	}
}

func sendClipCommand(t *testing.T, conn *websocket.Conn, command map[string]any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if err := wsjson.Write(ctx, conn, command); err != nil {
		t.Fatal(err)
	}
}

func TestOriginalChunkCanBeRelayedBeforeClipIsComplete(t *testing.T) {
	const chunkSize = 4 * 1024 * 1024
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)

	clip := addClip(t, f, host, chunkSize+20, "fight.mp4")
	if clip.ChunkSize != chunkSize {
		t.Fatalf("chunk size = %d", clip.ChunkSize)
	}
	path := "/api/rooms/" + host.Room + "/clips/" + clip.ID + "/chunks/"
	readClips(t, gws, func(s receivedClips) bool {
		return s.ActiveClip == clip.ID && len(s.Clips) == 1 && len(s.Clips[0].Ready) == 2 && !s.Clips[0].Ready[0]
	})
	const denied = http.StatusForbidden
	clipRequest(t, f, "GET", path+"1", guest.Token, nil, 404)
	clipRequest(t, f, "PUT", path+"1", guest.Token, make([]byte, 20), denied)
	clipRequest(t, f, "PUT", path+"1", host.Token, make([]byte, 19), 400)
	chunk := bytes.Repeat([]byte("APEX"), chunkSize/4)
	clipRequest(t, f, "PUT", path+"0", host.Token, chunk, 204)
	readClips(t, gws, func(s receivedClips) bool {
		return s.Type == "chunk_ready" && s.ClipID == clip.ID && s.Index == 0
	})
	readClips(t, gws, func(s receivedClips) bool {
		return len(s.Clips) == 1 && s.Clips[0].Ready[0] && !s.Clips[0].Ready[1]
	})
	clipRequest(t, f, "PUT", path+"0", host.Token, make([]byte, chunkSize), 204)
	got := clipRequest(t, f, "GET", path+"0", guest.Token, nil, 200)
	if !bytes.Equal(got, chunk) {
		t.Fatal("first chunk changed after an idempotent retry")
	}
	clipRequest(t, f, "PUT", path+"1", host.Token, []byte("distinct tail bytes!"), 204)

	late := f.join(t, host, "Late guest")
	lateSocket := f.connect(t, late)
	state := readClips(t, lateSocket, func(s receivedClips) bool { return len(s.Clips) == 1 })
	if !state.Clips[0].Ready[0] || !state.Clips[0].Ready[1] {
		t.Fatalf("late join got wrong bitmap: %+v", state)
	}
	got = clipRequest(t, f, "GET", path+"1", late.Token, nil, 200)
	if string(got) != "distinct tail bytes!" {
		t.Fatalf("tail bytes = %q", got)
	}
	otherRoom := f.create(t, "")
	clipRequest(t, f, "GET", path+"0", otherRoom.Token, nil, 401)
}

func TestAnyoneCanReorderAndSelectButOnlyOwnerOrHostCanDelete(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Uploader")
	gws := f.connect(t, guest)
	watcher := f.join(t, host, "Watcher")
	wws := f.connect(t, watcher)
	readState(t, hws, host.Member, 3, 3)
	readState(t, gws, host.Member, 3, 3)
	readState(t, wws, host.Member, 3, 3)
	a := addClip(t, f, host, 20, "a.webm")
	b := addClip(t, f, guest, 20, "b.mkv")
	waitForTwo := func(s receivedClips) bool { return len(s.Clips) == 2 && s.ActiveClip == a.ID }
	readClips(t, wws, waitForTwo)
	readClips(t, gws, waitForTwo)
	sendClipCommand(t, wws, map[string]any{"type": "reorder_clips", "clipIds": []string{b.ID, a.ID}})
	sendClipCommand(t, wws, map[string]any{"type": "select_clip", "clipId": b.ID})
	sendClipCommand(t, gws, map[string]any{"type": "media_progress", "clipId": b.ID, "progress": 1})
	readClips(t, hws, func(s receivedClips) bool {
		return len(s.Clips) == 2 && s.Clips[0].ID == b.ID && s.ActiveClip == b.ID &&
			s.Clips[0].Progress[guest.Member] == 1
	})
	sendClipCommand(t, wws, map[string]any{"type": "delete_clip", "clipId": b.ID})
	readClips(t, wws, func(s receivedClips) bool { return s.Type == "error" })
	dir := filepath.Join(f.root, host.Room)
	if files, err := os.ReadDir(dir); err != nil || len(files) != 2 {
		t.Fatalf("unauthorized deletion modified clip storage: %v, %v", files, err)
	}
	sendClipCommand(t, hws, map[string]any{"type": "delete_clip", "clipId": b.ID})
	readClips(t, gws, func(s receivedClips) bool { return len(s.Clips) == 1 && s.ActiveClip == a.ID })
	if files, err := os.ReadDir(dir); err != nil || len(files) != 1 {
		t.Fatalf("deletion did not release clip storage: %v, %v", files, err)
	}
	sendClipCommand(t, hws, map[string]any{"type": "delete_clip", "clipId": a.ID})
	readClips(t, wws, func(s receivedClips) bool { return s.Clips != nil && len(s.Clips) == 0 && s.ActiveClip == "" })
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatalf("uploader deletion did not release clip storage: %v, %v", files, err)
	}
}
