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
	Match, Percent    int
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
	if task.Member != a.Member || task.Match != 1 || task.Percent != 40 {
		t.Fatal(task)
	}
}

func TestLiveMatchWindowsAndNoFight(t *testing.T) {
	f := setup(t, "")
	a := f.create(t, "")
	host := f.connect(t, a)
	guest := f.connect(t, f.join(t, a, "guest"))
	end := time.Now().UnixMilli()
	for _, tc := range []struct {
		ws              *websocket.Conn
		id              string
		shift, duration int64
		want            int
	}{
		{host, "first", 0, 1200, 1},
		{guest, "near", 25, 1190, 1},
		{host, "next", 1800, 1200, 2},
		{guest, "late", 1860, 1260, 2},
		{host, "same-player", 1861, 1259, 3},
		{guest, "distant", 2050, 1259, 4},
		{host, "short", 2110, 300, 5},
	} {
		reportCut(t, tc.ws, tc.id, end+tc.shift*1000, tc.duration*1000, "empty", 100)
		if got := awaitTask(t, host, "", tc.id, "empty"); got.Match != tc.want {
			t.Errorf("%s: match %d, want %d", tc.id, got.Match, tc.want)
		}
	}
}

func TestLiveClipUsesReportedClockAndKeepsManualTitle(t *testing.T) {
	f := setup(t, "")
	a := f.create(t, "")
	host := f.connect(t, a)
	b := f.join(t, a, "guest")
	guest := f.connect(t, b)
	add := func(actor admission, ws *websocket.Conn, offset int64) publicClip {
		reportCut(t, ws, "local", time.Date(2026, 12, 20, 12, 21, 35, 0, time.UTC).UnixMilli()+offset, 1175000+offset, "cutting", 90)
		awaitTask(t, ws, actor.Member, "local", "cutting")
		fields := []byte(`{"name":"plain.mp4","width":1280,"height":720,"duration":92,"size":60,"autoCut":{"taskId":"local","startMs":495000,"endMs":587000,"offsetMinutes":480}}`)
		data := clipRequest(t, f, "POST", "/api/rooms/"+actor.Room+"/clips", actor.Token, fields, 201)
		var c publicClip
		if err := json.Unmarshal(data, &c); err != nil {
			t.Fatal(err)
		}
		return c
	}
	first := add(a, host, 0)
	if first.GroupID == "" {
		t.Fatal("missing live group")
	}
	state := readArrangement(t, host, func(s snapshot) bool { return len(s.Groups) == 1 })
	if state.Groups[0].Name != "第 1 局 · 战斗 01 · 20:10" {
		t.Fatal(state.Groups)
	}
	sendArrangementEdit(t, host, state.ArrangementVersion, "rename", map[string]any{"groupId": first.GroupID, "name": "进圈路线"})
	late := add(b, guest, 10000)
	if late.GroupID != first.GroupID {
		t.Fatal("late view mismatch")
	}
	state = readArrangement(t, host, func(s snapshot) bool { return len(s.Clips) == 2 })
	if state.Groups[0].Name != "进圈路线" {
		t.Fatal(state.Groups)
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
	if err := json.Unmarshal(data, &c); err != nil || c.GroupID == "" {
		t.Fatal(string(data))
	}
	state := readArrangement(t, host, func(s snapshot) bool { return s.Playback.ClipID == c.ID })
	if state.Playback.MediaTime != 1.25 || c.RecordingTime.At != 1797768000000-1200000 {
		t.Fatal("automatic selection lost the cut offset", state.Playback, c.RecordingTime)
	}
	reportCut(t, host, "race", 1797768000000, 1200000, "done", 100)
	if got := awaitTask(t, host, a.Member, "race", "done"); got.Match != 1 {
		t.Fatal(got)
	}
}
