package main

import (
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestAutoCutRegistrationRetry(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	fields := []byte(`{"operationId":"one","fingerprint":"` + strings.Repeat("a", 64) + `","name":"sample.mp4","width":1920,"height":1080,"duration":10,"size":60,"autoCut":{"startMs":0,"endMs":10000},"recordingTime":{"at":1734000000000,"source":"filename_start"}}`)
	var first publicClip
	for _, status := range []int{201, 200} {
		f.clock.Add(int64(6 * time.Minute))
		data := clipRequest(t, f, "POST", "/api/rooms/"+host.Room+"/clips", host.Token, fields, status)
		var c publicClip
		if err := json.Unmarshal(data, &c); err != nil || c.GroupID != "" || c.AutoCut == nil || (status == 200 && (first.ID != c.ID || first.UploadedAt != c.UploadedAt)) {
			t.Fatal(string(data))
		}
		first = c
	}
}

func TestAutoCutKeepsPlaybackOffsetsWithoutMakingGroups(t *testing.T) {
	r := &room{}
	add := func(owner string, raw string) *clip {
		var cut cutRange
		if err := json.Unmarshal([]byte(raw), &cut); err != nil {
			t.Fatal(err)
		}
		c := &clip{publicClip: publicClip{ID: randomID(12), Uploader: owner, UploaderName: owner,
			clipMetadata: clipMetadata{Duration: float64(cut.End-cut.Start) / 1000}}}
		r.clips = append(r.clips, c)
		c.describeCut(&cut)
		return c
	}
	a := add("A", `{"taskId":"a","startMs":10250,"endMs":20000,"requestedStartMs":11000,"requestedEndMs":16000}`)
	b := add("B", `{"taskId":"b","startMs":10000,"endMs":20000,"requestedStartMs":16000,"requestedEndMs":20000}`)
	c := add("C", `{"taskId":"c","startMs":11000,"endMs":16000}`)
	if a.GroupID != "" || b.GroupID != "" || c.GroupID != "" || len(r.groups) != 0 {
		t.Fatal("cut timing created a group")
	}
	r.activeClip = a.ID
	r.syncPlaybackForSelection(time.Now())
	if r.playback.MediaTime != 0.75 {
		t.Fatal("first visit should start at requested instant", r.playback)
	}
	r.playback.MediaTime = 0.25
	r.activeClip = c.ID
	r.syncPlaybackForSelection(time.Now())
	if r.playback.MediaTime != 0 {
		t.Fatal("legacy clip should start at zero", r.playback)
	}
	r.activeClip = a.ID
	r.syncPlaybackForSelection(time.Now())
	if r.playback.MediaTime != 0.25 {
		t.Fatal("bookmark in preroll should survive switching", r.playback)
	}
	for _, raw := range []string{
		`{"startMs":10000,"endMs":20000,"requestedStartMs":9000,"requestedEndMs":16000}`,
		`{"startMs":10000,"endMs":20000,"requestedStartMs":11000}`,
		`{"startMs":10000,"endMs":20000,"requestedStartMs":15000,"requestedEndMs":15000}`,
	} {
		if add("D", raw).AutoCut != nil {
			t.Fatal("accepted invalid requested range", raw)
		}
	}
}

func TestLateUploadsAlwaysAppend(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	post := func(batch string) publicClip {
		t.Helper()
		fields := []byte(`{"name":"sample.mp4","width":1920,"height":1080,"duration":10,"size":60,"uploadBatch":"` + batch + `"}`)
		data := clipRequest(t, f, "POST", "/api/rooms/"+host.Room+"/clips", host.Token, fields, 201)
		var clip publicClip
		if err := json.Unmarshal(data, &clip); err != nil {
			t.Fatal(err)
		}
		return clip
	}
	a := post("first")
	f.clock.Add(int64(6 * time.Minute))
	b := post("second")
	c := post("first")
	state := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 3 })
	if state.Clips[0].ID != a.ID || state.Clips[1].ID != b.ID || state.Clips[2].ID != c.ID {
		t.Fatal("late upload jumped ahead of a newer batch")
	}
}

func TestRoomDiscoveryViewAcrossMidnightAndDelayedRegistration(t *testing.T) {
	f := setup(t, "")
	start := time.Date(2026, 12, 26, 23, 59, 50, 0, time.UTC)
	at := func(seconds int) { f.clock.Store(start.Add(time.Duration(seconds) * time.Second).UnixNano()) }
	at(0)
	host := f.create(t, "")
	hws := f.connect(t, host)
	b, c := f.join(t, host, "B"), f.join(t, host, "C")
	bws, cws := f.connect(t, b), f.connect(t, c)
	state := readState(t, hws, host.Member, 3, 3)
	if state.GroupByDiscovery || len(state.DiscoveryGroups) != 0 {
		t.Fatal("a new room must be flat")
	}

	// The same task ID belongs to three different recorders. Their local
	// clocks disagree, and a refreshed progress report must not move a source.
	queued := map[string]any{"id": "same", "stage": "queued", "durationMs": 900000, "discoveryAgeMs": 0,
		"completedAt": start.Add(8 * time.Hour).UnixMilli(), "discoveredAt": 1}
	sendClipCommand(t, hws, map[string]any{"type": "cut_status", "task": queued})
	awaitTask(t, hws, host.Member, "same", "queued")
	at(70)
	queued["completedAt"] = start.Add(-7 * time.Hour).UnixMilli()
	sendClipCommand(t, bws, map[string]any{"type": "cut_status", "task": queued})
	awaitTask(t, hws, b.Member, "same", "queued")
	at(140)
	sendClipCommand(t, cws, map[string]any{"type": "cut_status", "task": queued})
	awaitTask(t, hws, c.Member, "same", "queued")
	queued["stage"] = "cutting"
	sendClipCommand(t, hws, map[string]any{"type": "cut_status", "task": queued})
	awaitTask(t, hws, host.Member, "same", "cutting")

	post := func(actor admission, seconds int, task string, age any) string {
		t.Helper()
		at(seconds)
		params := map[string]any{
			"name": "Replay 2026-01-01 03-22-12.mp4", "width": 1920, "height": 1080, "size": 20, "duration": 10,
			"uploadBatch": "same", "uploadedAt": 1, "uploadWindow": 1, "matchHint": strings.Repeat("aa", 32),
			"recordingTime": map[string]any{"at": start.UnixMilli(), "source": "filename_start"},
		}
		if task != "" {
			params["task"] = map[string]any{"id": task, "completedAt": start.UnixMilli(), "durationMs": 2000000, "stage": "cutting",
				"discoveryAgeMs": age, "discoveredAt": start.UnixMilli()}
			params["autoCut"] = map[string]any{"taskId": task, "startMs": 10000, "endMs": 20000}
		}
		fields, err := json.Marshal(params)
		if err != nil {
			t.Fatal(err)
		}
		out := clipRequest(t, f, "POST", "/api/rooms/"+actor.Room+"/clips", actor.Token, fields, 201)
		var clip publicClip
		if err := json.Unmarshal(out, &clip); err != nil || clip.UploadedAt != start.UnixMilli()+int64(seconds*1000) || clip.GroupID != "" {
			t.Fatalf("unexpected registration at %d: %s", seconds, out)
		}
		for _, k := range []string{"matchHint", "uploadBatch", "uploadWindow", "recordingTime", "groupingLocked", "discoveryAgeMs"} {
			if strings.Contains(string(out), k) {
				t.Fatalf("leaked %s", k)
			}
		}
		return clip.ID
	}
	b1 := post(b, 145, "same", 0)
	c1 := post(c, 150, "same", 0)
	manual := post(host, 155, "", nil)
	a1 := post(host, 360, "same", 0)
	legacy := post(b, 370, "legacy", nil)
	// A recovered HTTP request arrives before any socket report. Its source
	// was discovered exactly 90 seconds from the first, not 470 seconds.
	d := post(host, 470, "reconnected", 380000)
	bad := post(c, 471, "bad", -1)
	state = readArrangement(t, hws, func(s snapshot) bool { return len(s.Clips) == 7 })
	if state.GroupByDiscovery || len(state.Groups) != 0 || len(state.DiscoveryGroups) != 0 || state.ActiveClip != b1 {
		t.Fatal("a registration changed the default view or playback")
	}
	state = sendArrangementEdit(t, hws, state.ArrangementVersion, "create", map[string]any{"name": "人工编排", "clipIds": []string{a1, b1}})
	state = sendArrangementEdit(t, hws, state.ArrangementVersion, "next", map[string]any{"clipId": c1})
	on := map[string]any{"type": "set_discovery_grouping", "groupByDiscovery": true}
	sendClipCommand(t, bws, on)
	readPlayback(t, bws, func(m playbackMessage) bool { return m.Type == "error" && strings.Contains(m.Error, "房主") })
	sendClipCommand(t, hws, on)
	view := readArrangement(t, hws, func(s snapshot) bool { return s.GroupByDiscovery })
	if view.ArrangementVersion != state.ArrangementVersion || view.Playback != state.Playback ||
		!slices.Equal(view.PreloadOrder, state.PreloadOrder) || !slices.Equal(view.Groups, state.Groups) || view.NextClip != c1 {
		t.Fatal("changing view affected playback or manual arrangement")
	}
	a2 := post(host, 720, "same", 0)
	want := []discoveryGroup{
		{DiscoveredAt: start.UnixMilli(), ClipIDs: []string{a1, b1, d, a2}},
		{DiscoveredAt: start.Add(140 * time.Second).UnixMilli(), ClipIDs: []string{c1}},
		{ClipIDs: []string{manual, legacy, bad}},
	}
	check := func(got snapshot) {
		t.Helper()
		if !got.GroupByDiscovery || !reflect.DeepEqual(got.DiscoveryGroups, want) {
			t.Fatalf("got discovery view %+v, want %+v", got.DiscoveryGroups, want)
		}
		if got.Playback != state.Playback || got.ActiveClip != b1 || got.NextClip != c1 || !slices.Equal(got.Groups, state.Groups) {
			t.Fatal("view changed playback or manual group")
		}
		for i, id := range []string{a1, b1, c1, manual, legacy, d, bad, a2} {
			if got.Clips[i].ID != id {
				t.Fatalf("queue changed at index %d", i)
			}
		}
	}
	withLate := func(s snapshot) bool { return len(s.Clips) == 8 }
	check(readArrangement(t, hws, withLate))
	check(readArrangement(t, bws, withLate))
	check(readArrangement(t, cws, withLate))
	check(readState(t, f.connect(t, f.join(t, host, "Later")), host.Member, 4, 4))
	check(readState(t, f.connect(t, b), host.Member, 4, 4))
	sendClipCommand(t, hws, map[string]any{"type": "set_discovery_grouping", "groupByDiscovery": false})
	off := readArrangement(t, hws, func(s snapshot) bool { return !s.GroupByDiscovery && len(s.Clips) == 8 })
	if len(off.DiscoveryGroups) != 0 || !slices.Equal(off.Groups, state.Groups) || off.Playback != state.Playback ||
		off.NextClip != c1 || off.Clips[7].ID != a2 {
		t.Fatal("flat view lost queue edits")
	}
}
