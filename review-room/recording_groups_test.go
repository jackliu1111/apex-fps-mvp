package main

import (
	"encoding/json"
	"strings"
	"testing"
)

const recordingTask = "0123456789abcdef0123456789abcdef"

func registerRecording(t *testing.T, f *fixture, sender admission, operation, task, name string, status int) publicClip {
	t.Helper()
	return registerRecordingBatch(t, f, sender, operation, task, name, "", status)
}

func registerRecordingBatch(t *testing.T, f *fixture, sender admission, operation, task, name, batch string, status int) publicClip {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"name": "export.mp4", "size": 64, "duration": 12, "width": 320, "height": 180,
		"operationId": operation, "fingerprint": strings.Repeat("b", 64),
		"recordingName": name, "recordingBatch": batch, "autoCut": map[string]any{"taskId": task, "startMs": 1000, "endMs": 13000},
	})
	if err != nil {
		t.Fatal(err)
	}
	data := clipRequest(t, f, "POST", "/api/rooms/"+sender.Room+"/clips", sender.Token, body, status)
	var c publicClip
	if status < 400 && (json.Unmarshal(data, &c) != nil || c.ID == "") {
		t.Fatalf("missing clip in %s", data)
	}
	return c
}

func TestRecordingGroupsPreserveEdits(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	ing := startAssistantIngest(t, f, host, host.Token)
	post := func(op string, status int) publicClip {
		return registerRecording(t, f, ing.admission, op, recordingTask, "亡灵.排位.mp4", status)
	}
	first := post("candidate-3", 201)
	if first.GroupID == "" || first.DisplayName != "" || first.Name != "export.mp4" ||
		first.SourceName != "亡灵.排位" || first.SourceFileName != "亡灵.排位.mp4" ||
		first.SourceNumber != 1 || first.SourceGroupID != first.GroupID {
		t.Fatalf("missing default recording group or unexpected title: %+v", first)
	}
	retry := post("candidate-3", 200)
	second := post("candidate-8", 201)
	if retry.ID != first.ID || retry.SourceNumber != 1 || second.GroupID != first.GroupID || second.SourceNumber != 2 {
		t.Fatal("registration retry duplicated a clip or created another group")
	}
	state := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 2 })
	if len(state.Groups) != 1 || state.Groups[0].Name != "亡灵.排位" {
		t.Fatalf("unexpected groups %+v", state.Groups)
	}
	edit := func(op string, args map[string]any) {
		t.Helper()
		state = sendArrangementEdit(t, ws, state.ArrangementVersion, op, args)
	}
	group := first.GroupID
	edit("rename", map[string]any{"groupId": group, "name": "首战"})
	edit("rename_clip", map[string]any{"clipId": second.ID, "name": "留看"})
	edit("create", map[string]any{"name": "另一波", "clipIds": []string{first.ID}})
	other := state.Groups[1].ID
	ing = startAssistantIngest(t, f, host, host.Token)
	third := post("candidate-17", 201)
	state = readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 3 })
	if state.ActiveClip != first.ID || len(state.Groups) != 2 || state.Groups[0].Name != "首战" ||
		state.Clips[0].ID != second.ID || state.Clips[0].DisplayName != "留看" || state.Clips[0].SourceNumber != 2 ||
		state.Clips[1].ID != third.ID || third.SourceNumber != 3 || third.GroupID != group ||
		state.Clips[2].ID != first.ID || state.Clips[2].GroupID != other || state.Clips[2].SourceGroupID != group {
		t.Fatalf("a later batch overwrote edits or changed playback: %+v", state)
	}
	edit("rename_clip", map[string]any{"clipId": second.ID, "name": ""})
	if c := state.Clips[0]; c.DisplayName != "" || c.SourceNumber != 2 {
		t.Fatal("clearing the custom title lost the source number")
	}
	edit("dissolve", map[string]any{"groupId": group})
	fourth := post("candidate-20", 201)
	state = readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 4 })
	if len(state.Groups) != 1 || state.Groups[0].ID != other || fourth.GroupID != "" ||
		fourth.SourceGroupID != group || fourth.SourceNumber != 4 {
		t.Fatal("later upload revived a dissolved group or lost its number")
	}
}

func TestRecordingGroupAfterDelete(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	ing := startAssistantIngest(t, f, host, host.Token)
	post := func(op string, status int) publicClip {
		return registerRecording(t, f, ing.admission, op, recordingTask, "Game.MOV", status)
	}
	first := post("one", 201)
	readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 1 })
	sendClipCommand(t, ws, map[string]any{"type": "delete_clip", "clipId": first.ID})
	state := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 0 })
	if len(state.Groups) != 0 {
		t.Fatal("left empty auto group after last deletion")
	}
	post("one", 404)
	second := post("two", 201)
	if second.SourceNumber != 2 || second.GroupID == "" || second.GroupID != first.GroupID {
		t.Fatal("deleting the last clip lost the numbering or source group")
	}
	state = readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 1 })
	state = sendArrangementEdit(t, ws, state.ArrangementVersion, "move", map[string]any{"clipIds": []string{second.ID}})
	if len(state.Groups) != 0 || state.Clips[0].SourceGroupID != first.GroupID {
		t.Fatal("moving the last clip left an empty auto group or lost provenance")
	}
}

func TestRecordingGroupScopeAndClaim(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	guest := f.join(t, host, "小林")
	f.connect(t, guest)
	readState(t, ws, host.Member, 2, 2)
	anonymous := startAssistantIngest(t, f, host, "")
	guestUpload := startAssistantIngest(t, f, host, guest.Token)
	post := func(ing ingestAdmission, op, task string) publicClip {
		return registerRecording(t, f, ing.admission, op, task, "同名.mkv", 201)
	}
	first := post(anonymous, "one", recordingTask)
	other := post(guestUpload, "one", recordingTask)
	differentFile := post(guestUpload, "two", strings.Repeat("b", 32))
	if first.GroupID == "" || other.GroupID == first.GroupID || other.SourceNumber != 1 ||
		differentFile.GroupID == other.GroupID || differentFile.SourceNumber != 1 {
		t.Fatal("two authors or two same-named recordings shared a group")
	}
	claimAs(t, f, host, anonymous.ClaimToken, 200)
	next := post(startAssistantIngest(t, f, host, host.Token), "three", recordingTask)
	if next.Uploader != host.Member || next.GroupID != first.GroupID || next.SourceNumber != 2 {
		t.Fatal("claim or new upload session split one author's recording")
	}
}

func TestRecordingGroupRequiresHelperAndBasename(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	ing := startAssistantIngest(t, f, host, host.Token)
	for _, c := range []publicClip{
		registerRecording(t, f, host, "browser", recordingTask, "valid.mp4", 201),
		registerRecording(t, f, ing.admission, "missing", recordingTask, "", 201),
		registerRecording(t, f, ing.admission, "windows", recordingTask, `E:\private\x.mp4`, 201),
		registerRecording(t, f, ing.admission, "mac", recordingTask, "/private/x.mp4", 201),
		registerRecording(t, f, ing.admission, "bad-task", "bad", "valid.mp4", 201),
	} {
		if c.SourceNumber != 0 || c.GroupID != "" || c.SourceFileName != "" || c.SourceName != "" {
			t.Fatalf("untrusted metadata affected room arrangement: %+v", c)
		}
	}
}

func TestRecordingGroupAnonymousBatchDoesNotGrantAuthorship(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	batch := strings.Repeat("c", 64)
	other := strings.Repeat("d", 64)
	stem := strings.Repeat("录", 240)
	post := func(ing ingestAdmission, op, id string) publicClip {
		return registerRecordingBatch(t, f, ing.admission, op, recordingTask, stem+".WEBM", id, 201)
	}
	a := startAssistantIngest(t, f, host, "")
	b := startAssistantIngest(t, f, host, "")
	first := post(a, "one", batch)
	second := post(b, "two", batch)
	if first.GroupID == "" || first.GroupID != second.GroupID || second.SourceNumber != 2 ||
		first.Uploader != a.Member || second.Uploader != b.Member || first.Uploader == second.Uploader {
		t.Fatal("one invitation must group separate sessions without changing either uploader")
	}
	third := post(startAssistantIngest(t, f, host, ""), "three", other)
	if third.GroupID == first.GroupID || third.SourceNumber != 1 {
		t.Fatal("different invitation controls must not share a source series")
	}
	invalid := strings.ToUpper(batch)
	if post(a, "four", invalid).GroupID == post(startAssistantIngest(t, f, host, ""), "five", invalid).GroupID {
		t.Fatal("invalid batches must stay isolated per session")
	}
	claimAs(t, f, host, b.ClaimToken, 200)
	viewer := startAssistantIngest(t, f, host, host.Token)
	later := post(viewer, "six", other)
	if later.GroupID != first.GroupID || later.SourceNumber != 3 || later.Uploader != host.Member {
		t.Fatal("the verified claim must follow the original group across new sessions")
	}
	state := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 6 })
	if state.Groups[0].Name != stem || state.Clips[0].Uploader != a.Member || state.Clips[1].Uploader != host.Member {
		t.Fatal("truncated an original name or claimed another uploader's clip")
	}
	data, err := json.Marshal(state)
	if err != nil || strings.Contains(string(data), batch) || strings.Contains(string(data), "recordingBatch") {
		t.Fatal("private batch metadata appeared in the public room")
	}
}
