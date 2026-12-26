package main

import (
	"encoding/json"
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
		if err := json.Unmarshal(data, &c); err != nil || c.GroupID != "" || c.AutoCut == nil || (status == 200 && (first.ID != c.ID || first.UploadedAt != c.UploadedAt || first.UploadWindow != c.UploadWindow)) {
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

// File names, source lengths, clock offsets and overlapping cut intervals
// used to create competing automatic groups. Only registration time matters.
func TestUploadWindowsAcrossThreeMembersAndSlowBatches(t *testing.T) {
	f := setup(t, "")
	const start = int64(1797767999000)
	f.clock.Store(start * int64(time.Millisecond))
	host := f.create(t, "")
	ws := f.connect(t, host)
	b, c := f.join(t, host, "B"), f.join(t, host, "C")
	f.connect(t, b)
	f.connect(t, c)
	readState(t, ws, host.Member, 3, 3)
	post := func(actor admission, seconds int64, batch, task string, from int, want int64) publicClip {
		t.Helper()
		f.clock.Store((start + seconds*1000) * int64(time.Millisecond))
		params := map[string]any{
			"name": "Replay 2026-01-01 03-22-12.mp4", "width": 1920, "height": 1080, "size": 20, "duration": 10,
			"uploadBatch": batch, "uploadedAt": 1, "uploadWindow": 1, "matchHint": strings.Repeat("aa", 32),
			"recordingTime": map[string]any{"at": 1710000000000, "source": "filename_start"},
		}
		if task != "" {
			params["task"] = map[string]any{"id": task, "completedAt": start - int64(from)*1000, "durationMs": 2000000, "stage": "cutting", "match": 99}
			params["autoCut"] = map[string]any{"taskId": task, "startMs": from * 1000, "endMs": (from + 10) * 1000}
		}
		fields, err := json.Marshal(params)
		if err != nil {
			t.Fatal(err)
		}
		out := clipRequest(t, f, "POST", "/api/rooms/"+actor.Room+"/clips", actor.Token, fields, 201)
		var clip publicClip
		if err := json.Unmarshal(out, &clip); err != nil || clip.UploadWindow != start+want*1000 || clip.UploadedAt != start+seconds*1000 || clip.GroupID != "" {
			t.Fatalf("registration at %d should have window %d and no group, got %s", seconds, want, out)
		}
		for _, k := range []string{"matchHint", "uploadBatch", "recordingTime", "groupingLocked"} {
			if strings.Contains(string(out), k) {
				t.Fatalf("leaked %s", k)
			}
		}
		return clip
	}
	a1 := post(host, 0, "", "rolling", 0, 0)
	b1 := post(b, 120, "same-id", "", 0, 0)
	c1 := post(c, 299, "", "other", 1450, 0)
	c2 := post(c, 300, "same-id", "", 0, 300)     // same selection ID, different member
	a2 := post(host, 335, "", "rolling", 1800, 0) // one source even across long exports
	b2 := post(b, 420, "same-id", "", 0, 0)       // one multi-file selection
	a3 := post(host, 450, "", "new", 0, 300)
	c3 := post(c, 620, "", "rolling", 0, 620) // automatic IDs are scoped by member too
	state := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 8 })
	if len(state.Groups) != 0 || state.ActiveClip != a1.ID || state.ArrangementVersion != 8 {
		t.Fatal("registration should not edit playback or create groups", state)
	}
	for i, want := range []publicClip{a1, b1, c1, a2, b2, c2, a3, c3} {
		if state.Clips[i].ID != want.ID || state.Clips[i].UploadWindow != want.UploadWindow {
			t.Fatalf("row %d differs from registration", i)
		}
	}
	edited := sendArrangementEdit(t, ws, state.ArrangementVersion, "create", map[string]any{"name": "用户选的两段", "clipIds": []string{a1.ID, b1.ID}})
	post(host, 650, "", "rolling", 900, 0)
	latest := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 9 })
	if len(latest.Groups) != 1 || latest.Groups[0] != edited.Groups[0] || latest.Clips[0].ID != a1.ID || latest.Clips[1].ID != b1.ID {
		t.Fatal("late batch changed a manual group")
	}
	for _, item := range latest.Clips[2:] {
		if item.GroupID != "" {
			t.Fatal("late batch joined a manual group")
		}
	}
}
