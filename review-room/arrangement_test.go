package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// Sorting pending media ahead of an annotated frame used to change playback,
// discard annotations and cancel the current transfer.
func TestReorderDoesNotSwitchPausedFrame(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	a := addClip(t, f, host, 5, "first.mp4")
	b := addClip(t, f, host, 5, "pending.mp4")
	sendClipCommand(t, ws, map[string]any{"type": "seek", "clipId": a.ID, "mediaTime": 1.25})
	paused := readArrangement(t, ws, func(s snapshot) bool { return s.Playback.Action == "seek" })
	sendClipCommand(t, ws, map[string]any{
		"type": "stroke_start", "clipId": a.ID, "frameVersion": paused.Playback.FrameVersion,
		"strokeId": "keep", "points": []brushPoint{{X: 0.4, Y: 0.2}},
	})
	readBrush(t, ws, func(b receivedBrushFrame) bool { return b.Type == "stroke_start" })
	sendClipCommand(t, ws, map[string]any{"type": "reorder_clips", "clipIds": []string{b.ID, a.ID}})
	sorted := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 2 && s.Clips[0].ID == b.ID })
	if sorted.ActiveClip != a.ID || sorted.Playback != paused.Playback || sorted.UploadFocus != a.ID ||
		len(sorted.Strokes) != 1 || sorted.Strokes[0].ID != "keep" {
		t.Fatalf("sort changed current review: before=%+v after=%+v stroke count=%d focus changed=%t",
			paused.Playback, sorted.Playback, len(sorted.Strokes), sorted.UploadFocus != a.ID)
	}
}

func readArrangement(t *testing.T, ws *websocket.Conn, match func(snapshot) bool) snapshot {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	for {
		var packet struct {
			snapshot
			Type  string
			Error string
		}
		if err := wsjson.Read(ctx, ws, &packet); err != nil {
			t.Fatal(err)
		}
		if packet.Type == "error" {
			t.Fatal(packet.Error)
		}
		if packet.Type == "" && match(packet.snapshot) {
			return packet.snapshot
		}
	}
}

func sendArrangementEdit(t *testing.T, ws *websocket.Conn, version uint64, op string, args map[string]any) snapshot {
	t.Helper()
	args["type"], args["arrangementVersion"], args["op"] = "edit_arrangement", version, op
	sendClipCommand(t, ws, args)
	return readArrangement(t, ws, func(s snapshot) bool { return s.ArrangementVersion == version+1 })
}

func TestCollaborativeArrangementPreservesPlaybackAndGroups(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)
	a := addClip(t, f, host, 5, "a.mp4")
	b := addClip(t, f, guest, 5, "b.mp4")
	c := addClip(t, f, guest, 5, "c.mp4")
	sendClipCommand(t, hws, map[string]any{"type": "force_play", "clipId": a.ID})
	state := readArrangement(t, hws, func(s snapshot) bool { return s.Playback.State == playbackPlaying })
	start := state.Playback
	if state.ArrangementVersion != 3 || state.ActiveClip != a.ID {
		t.Fatal("registration did not advance the arrangement independently")
	}
	f.clock.Store(int64(500 * time.Millisecond))
	edit := func(conn *websocket.Conn, op string, args map[string]any) {
		t.Helper()
		state = sendArrangementEdit(t, conn, state.ArrangementVersion, op, args)
		if state.Playback != start || state.ActiveClip != a.ID {
			t.Fatalf("%s affected playback: %+v", op, state.Playback)
		}
	}
	check := func(groupCount int, want ...string) {
		t.Helper()
		if len(state.Clips) != len(want) || len(state.Groups) != groupCount {
			t.Fatalf("wrong counts in %+v", state)
		}
		for i, id := range want {
			if state.Clips[i].ID != id {
				t.Fatalf("position %d: got %v, want %v", i, state.Clips[i].ID, id)
			}
		}
	}
	edit(gws, "create", map[string]any{"name": "  First  ", "clipIds": []string{b.ID, a.ID}})
	first := state.Groups[0].ID
	if first == "" || state.Groups[0].Name != "First" || state.Clips[0].GroupID != first || state.Clips[1].GroupID != first || state.Clips[2].GroupID != "" {
		t.Fatalf("unexpected group %+v", state)
	}
	check(1, b.ID, a.ID, c.ID)
	edit(hws, "create", map[string]any{"name": "Second"})
	second := state.Groups[1].ID
	edit(hws, "move", map[string]any{"groupId": second, "clipIds": []string{c.ID}})
	edit(gws, "rename", map[string]any{"groupId": second, "name": "Round two"})
	edit(hws, "move_group", map[string]any{"groupId": second, "beforeId": first})
	check(2, c.ID, b.ID, a.ID)
	if state.Groups[0].ID != second || state.Groups[0].Name != "Round two" {
		t.Fatalf("group order or rename lost: %+v", state.Groups)
	}
	edit(hws, "merge", map[string]any{"groupId": second, "targetGroupId": first})
	check(1, b.ID, a.ID, c.ID)
	for _, item := range state.Clips {
		if item.GroupID != first {
			t.Fatalf("merge lost membership: %+v", item)
		}
	}
	edit(gws, "move", map[string]any{"groupId": first, "clipIds": []string{c.ID, b.ID}, "beforeId": a.ID})
	check(1, c.ID, b.ID, a.ID)
	edit(hws, "rename_clip", map[string]any{"clipId": c.ID, "name": "New title"})
	if state.Clips[0].Name != "c.mp4" || state.Clips[0].DisplayName != "New title" {
		t.Fatalf("renaming must not alter source identity: %+v", state.Clips[0])
	}
	edit(gws, "next", map[string]any{"clipId": b.ID})
	if state.NextClip != b.ID {
		t.Fatalf("next was not pinned: %+v", state)
	}
	edit(hws, "move", map[string]any{"groupId": "", "clipIds": []string{c.ID}})
	check(1, b.ID, a.ID, c.ID)
	if !state.Clips[2].GroupingLocked {
		t.Fatal("manual removal should exclude this clip from future suggestions")
	}
	edit(gws, "dissolve", map[string]any{"groupId": first})
	check(0, b.ID, a.ID, c.ID)
	for _, item := range state.Clips {
		if item.GroupID != "" || !item.GroupingLocked {
			t.Fatalf("dissolving must preserve clips and manual intent: %+v", item)
		}
	}
	late := f.connect(t, f.join(t, host, "Later"))
	current := readState(t, late, host.Member, 3, 3)
	if current.ArrangementVersion != state.ArrangementVersion || current.NextClip != b.ID || current.Clips[2].DisplayName != "New title" {
		t.Fatalf("late joiner did not see edits: %+v", current)
	}
	sendClipCommand(t, late, map[string]any{"type": "select_clip", "clipId": b.ID})
	selected := readArrangement(t, hws, func(s snapshot) bool { return s.ActiveClip == b.ID })
	if selected.NextClip != "" || selected.ArrangementVersion != current.ArrangementVersion+1 || selected.Playback.State != playbackPaused {
		t.Fatalf("select did not consume next: %+v", selected)
	}
}

func TestConcurrentArrangementRejectsStaleAndInvalidEdits(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, hws, host.Member, 2, 2)
	readState(t, gws, host.Member, 2, 2)
	a := addClip(t, f, host, 1, "first.mp4")
	b := addClip(t, f, guest, 1, "second.mp4")
	state := sendArrangementEdit(t, hws, 2, "create", map[string]any{"name": "First", "clipIds": []string{a.ID}})
	// Both edits were prepared against v2. The second must not silently
	// overwrite the group, even though both clips still exist.
	sendClipCommand(t, gws, map[string]any{"type": "edit_arrangement", "arrangementVersion": 2, "op": "move", "groupId": "", "clipIds": []string{a.ID}})
	readPlayback(t, gws, func(m playbackMessage) bool { return m.Type == "error" && m.Error != "" })
	after := readArrangement(t, gws, func(s snapshot) bool { return s.ArrangementVersion == state.ArrangementVersion })
	if len(after.Groups) != 1 || after.Clips[0].GroupID != state.Groups[0].ID {
		t.Fatalf("stale edit changed the arrangement: %+v", after)
	}
	gid := state.Groups[0].ID
	for _, args := range []map[string]any{
		{"op": "create", "name": "missing clip", "clipIds": []string{b.ID, "missing"}},
		{"op": "create", "name": "  "},
		{"op": "rename", "groupId": gid, "name": strings.Repeat("字", 61)},
		{"op": "rename_clip", "clipId": b.ID, "name": "a\nb"},
		{"op": "merge", "groupId": gid, "targetGroupId": gid},
		{"op": "merge", "groupId": gid, "targetGroupId": "missing"},
		{"op": "dissolve", "groupId": "missing"},
		{"op": "move", "groupId": gid, "clipIds": []string{b.ID, b.ID}},
		{"op": "move", "groupId": gid, "clipIds": []string{b.ID}, "beforeId": "missing"},
		{"op": "move", "groupId": "", "clipIds": []string{b.ID}, "beforeId": a.ID},
		{"op": "move_group", "groupId": gid, "beforeId": "missing"},
		{"op": "next", "clipId": a.ID},
		{"op": "reject", "clipIds": []string{b.ID}},
		{"op": "unknown"},
	} {
		args["type"] = "edit_arrangement"
		args["arrangementVersion"] = state.ArrangementVersion
		sendClipCommand(t, gws, args)
		readPlayback(t, gws, func(m playbackMessage) bool { return m.Type == "error" })
	}
	sendClipCommand(t, gws, map[string]any{"type": "reorder_clips", "clipIds": []string{b.ID, a.ID}})
	readPlayback(t, gws, func(m playbackMessage) bool { return m.Type == "error" })
	final := sendArrangementEdit(t, gws, state.ArrangementVersion, "rename", map[string]any{"groupId": gid, "name": "Accepted"})
	if len(final.Groups) != 1 || final.Groups[0].Name != "Accepted" || final.Clips[0].ID != a.ID || final.Clips[1].GroupID != "" || final.Clips[1].DisplayName != "" {
		t.Fatalf("invalid edits partially applied: %+v", final)
	}
}

func TestRejectedPairsAndNextSurviveReconnectAndExpireOnDelete(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	hws := f.connect(t, host)
	readState(t, hws, host.Member, 1, 1)
	a := addClip(t, f, host, 1, "first.mp4")
	guest := f.join(t, host, "Guest")
	gws := f.connect(t, guest)
	readState(t, gws, host.Member, 2, 2)
	b := addClip(t, f, guest, 1, "second.mp4")
	state := sendArrangementEdit(t, hws, 2, "reject", map[string]any{"clipIds": []string{a.ID, b.ID}})
	if len(state.RejectedPairs) != 1 {
		t.Fatalf("missing rejection: %+v", state)
	}
	state = sendArrangementEdit(t, hws, state.ArrangementVersion, "next", map[string]any{"clipId": b.ID})
	rejoined := f.connect(t, guest)
	seen := readState(t, rejoined, host.Member, 2, 2)
	if len(seen.RejectedPairs) != 1 || seen.NextClip != b.ID {
		t.Fatalf("reconnect lost arrangement: %+v", seen)
	}
	sendClipCommand(t, rejoined, map[string]any{"type": "delete_clip", "clipId": b.ID})
	final := readArrangement(t, hws, func(s snapshot) bool { return len(s.Clips) == 1 })
	if final.NextClip != "" || len(final.RejectedPairs) != 0 || final.ArrangementVersion != state.ArrangementVersion+1 || final.Playback != state.Playback {
		t.Fatalf("deleting next left a stale reference or changed current playback: %+v", final)
	}
}

func TestRegistrationDropsInvalidTimeWithoutBlockingReview(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	for _, test := range []struct {
		value string
		valid bool
	}{
		{`{"at":1734000000000,"source":"filename_start"}`, true},
		{`{"at":4102444799999,"source":"filename_end"}`, true},
		{`{"at":4102444800000,"source":"filename_end"}`, false},
		{`{"at":946684799999,"source":"filename_start"}`, false},
		{`{"at":1734000000000,"source":"modified"}`, false},
		{`{"at":1734000000000,"source":"container"}`, false},
		{`{"at":"not-a-time","source":"filename_start"}`, false},
		{`"bad"`, false},
	} {
		fields := []byte(`{"name":"sample.mp4","width":1920,"height":1080,"duration":10,"size":60,"recordingTime":` + test.value + `}`)
		data := clipRequest(t, f, "POST", "/api/rooms/"+host.Room+"/clips", host.Token, fields, 201)
		var c publicClip
		if err := json.Unmarshal(data, &c); err != nil {
			t.Fatal(err)
		}
		if (c.RecordingTime != nil) != test.valid {
			t.Fatalf("registration of %s returned %s", test.value, data)
		}
		current := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) > 0 && s.Clips[len(s.Clips)-1].ID == c.ID })
		if (current.Clips[len(current.Clips)-1].RecordingTime != nil) != test.valid {
			t.Fatalf("snapshot recording time differs for %s", test.value)
		}
	}
}

func TestRegistrationAndDeletionInvalidatePendingEdits(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	first := addClip(t, f, host, 1, "first.mp4")
	second := addClip(t, f, host, 1, "second.mp4")
	sendClipCommand(t, ws, map[string]any{"type": "seek", "clipId": first.ID, "mediaTime": 1.25})
	before := readArrangement(t, ws, func(s snapshot) bool { return s.Playback.Action == "seek" })
	third := addClip(t, f, host, 1, "third.mp4")
	afterAdd := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 3 })
	if afterAdd.ArrangementVersion != before.ArrangementVersion+1 || afterAdd.Playback != before.Playback {
		t.Fatalf("new upload changed review or failed to advance revision: %+v", afterAdd)
	}
	stale := func(version uint64) {
		t.Helper()
		sendClipCommand(t, ws, map[string]any{"type": "edit_arrangement", "arrangementVersion": version, "op": "rename_clip", "clipId": second.ID, "name": "stale"})
		msg := readPlayback(t, ws, func(m playbackMessage) bool { return m.Type == "error" })
		if msg.Error != staleArrangement {
			t.Fatalf("stale command: %q", msg.Error)
		}
		fresh := readArrangement(t, ws, func(s snapshot) bool { return s.ArrangementVersion > version })
		if fresh.Clips[0].DisplayName != "" || fresh.Clips[1].DisplayName != "" {
			t.Fatal("out-of-date name was applied")
		}
	}
	stale(before.ArrangementVersion)
	pinned := sendArrangementEdit(t, ws, afterAdd.ArrangementVersion, "next", map[string]any{"clipId": third.ID})
	sendClipCommand(t, ws, map[string]any{"type": "delete_clip", "clipId": first.ID})
	afterDelete := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 2 })
	if afterDelete.ArrangementVersion != pinned.ArrangementVersion+1 || afterDelete.NextClip != "" ||
		afterDelete.ActiveClip != third.ID || afterDelete.Playback.ClipID != third.ID || afterDelete.Playback.State != playbackPaused || afterDelete.Playback.MediaTime != 0 {
		t.Fatalf("deleting the active clip did not advance to the pinned one: %+v", afterDelete)
	}
	stale(pinned.ArrangementVersion)
}

func TestArrangementResultGoesOnlyToTheSubmittingSocket(t *testing.T) {
	s, rooms, _ := preloadFixture(1)
	r := rooms[0]
	sender, other := r.members[0], r.members[1]
	sender.token, other.token = "first-editor", "second-editor"
	for _, m := range r.members {
		for len(m.peer.updates) > 0 {
			<-m.peer.updates
		}
	}
	base := r.arrangementVersion
	edit := roomCommand{Type: "edit_arrangement", Op: "create", Name: "team", ArrangementVersion: &base, EditID: 5}
	s.command(r, sender, sender.peer, edit)
	if len(sender.peer.updates) != 2 || len(other.peer.updates) != 1 {
		t.Fatal("expected a shared snapshot and a private result")
	}
	for _, m := range r.members {
		if state, ok := (<-m.peer.updates).(snapshot); !ok || len(state.Groups) != 1 {
			t.Fatal("successful edit was not published first")
		}
	}
	if result, ok := (<-sender.peer.updates).(arrangementResult); !ok || result.EditID != 5 || result.Error != "" {
		t.Fatal("missing matching success result")
	}
	edit.EditID = 6
	s.command(r, other, other.peer, edit)
	if len(other.peer.updates) != 2 || len(sender.peer.updates) != 0 {
		t.Fatal("stale result leaked to another editor")
	}
	if result, ok := (<-other.peer.updates).(arrangementResult); !ok || result.EditID != 6 || result.Error != staleArrangement {
		t.Fatal("missing matching conflict result")
	}
	if state, ok := (<-other.peer.updates).(snapshot); !ok || len(state.Groups) != 1 || state.ArrangementVersion != base+1 {
		t.Fatal("conflict did not preserve current state")
	}
}
