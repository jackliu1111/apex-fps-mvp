package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type reportedTask struct {
	ID, Member, Stage string
	Percent           int
}

func awaitTask(t *testing.T, ws *websocket.Conn, member, id, stage string) reportedTask {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	for {
		var packet struct {
			CutTasks []reportedTask
			Error    string
		}
		if err := wsjson.Read(ctx, ws, &packet); err != nil {
			t.Fatal(err)
		}
		if packet.Error != "" {
			t.Fatal(packet.Error)
		}
		for _, task := range packet.CutTasks {
			if task.ID == id && task.Stage == stage && (member == "" || task.Member == member) {
				return task
			}
		}
	}
}

func reportCut(t *testing.T, ws *websocket.Conn, id string, end, duration int64, stage string, pct int) {
	t.Helper()
	sendClipCommand(t, ws, map[string]any{"type": "cut_status", "task": map[string]any{
		"id": id, "completedAt": end, "durationMs": duration, "stage": stage, "percent": pct}})
}

func TestPeerSeesAnalysisBeforeAnyUpload(t *testing.T) {
	f := setup(t, "")
	a := f.create(t, "")
	host := f.connect(t, a)
	guest := f.connect(t, f.join(t, a, "guest"))
	reportCut(t, host, "a", time.Now().UnixMilli(), 1200000, "analyzing", 40)
	task := awaitTask(t, guest, a.Member, "a", "analyzing")
	if task.Member != a.Member || task.Percent != 40 {
		t.Fatal(task)
	}
}

func TestDepartedActivityDoesNotFillThePlaylist(t *testing.T) {
	f := setup(t, "")
	a := f.create(t, "")
	host := f.connect(t, a)
	b := f.join(t, a, "viewer")
	guest := f.connect(t, b)
	reportCut(t, host, "notice", time.Now().UnixMilli(), 1200000, "retry", 40)
	awaitTask(t, guest, a.Member, "notice", "retry")
	host.CloseNow()
	state := readArrangement(t, guest, func(s snapshot) bool { return len(s.Members) == 1 })
	if len(state.CutTasks) != 0 {
		t.Errorf("departed member still on the activity list: %+v", state.CutTasks)
	}
	f.connect(t, a)
	state = readArrangement(t, guest, func(s snapshot) bool { return len(s.Members) == 2 })
	if len(state.CutTasks) != 1 || state.CutTasks[0].Stage != "stopped" || state.CutTasks[0].Reason != "" {
		t.Fatalf("a new page cannot retry the previous page's job: %+v", state.CutTasks)
	}
	f.post(t, "/api/rooms/"+a.Room+"/leave", a.Token, nil, 204)
	state = readArrangement(t, guest, func(s snapshot) bool { return len(s.Members) == 1 })
	if len(state.CutTasks) != 0 {
		t.Fatalf("activity retained after leaving: %+v", state.CutTasks)
	}
}

func TestRefreshDoesNotLeavePhantomAnalysis(t *testing.T) {
	f := setup(t, "")
	a := f.create(t, "")
	host := f.connect(t, a)
	guest := f.connect(t, f.join(t, a, "guest"))
	reportCut(t, host, "refresh", time.Now().UnixMilli(), 1200000, "analyzing", 40)
	awaitTask(t, guest, a.Member, "refresh", "analyzing")
	f.connect(t, a)
	awaitTask(t, guest, a.Member, "refresh", "stopped")
}

func TestLiveRegistrationBeforeSocketReport(t *testing.T) {
	f := setup(t, "")
	a := f.create(t, "")
	host := f.connect(t, a)
	readState(t, host, a.Member, 1, 1)
	fields := []byte(`{"name":"plain.mp4","width":1280,"height":720,"duration":10,"size":60,"autoCut":{"taskId":"race","requestedStartMs":1250,"requestedEndMs":9750,"startMs":0,"endMs":10000,"offsetMinutes":0},"task":{"id":"race","completedAt":1797768000000,"durationMs":1200000,"stage":"cutting","percent":40}}`)
	data := clipRequest(t, f, "POST", "/api/rooms/"+a.Room+"/clips", a.Token, fields, 201)
	var c publicClip
	if err := json.Unmarshal(data, &c); err != nil || c.GroupID != "" {
		t.Fatal(string(data))
	}
	state := readArrangement(t, host, func(s snapshot) bool { return s.Playback.ClipID == c.ID })
	if state.Playback.MediaTime != 1.25 || c.AutoCut == nil || len(state.Groups) != 0 {
		t.Fatal("automatic selection lost the cut offset", state.Playback, c.AutoCut)
	}
	reportCut(t, host, "race", 1797768000000, 1200000, "done", 100)
	if got := awaitTask(t, host, a.Member, "race", "done"); got.Percent != 100 {
		t.Fatal(got)
	}
}
