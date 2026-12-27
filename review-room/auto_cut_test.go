package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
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

func TestManualCutRegistrationRetry(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	f.connect(t, guest)
	readState(t, ws, host.Member, 2, 2)
	post := func(actor admission, fingerprint string, status int) publicClip {
		t.Helper()
		fields := []byte(`{"operationId":"selection","fingerprint":"` + fingerprint + `","name":"selection.mp4","width":1920,"height":1080,"duration":10,"size":60}`)
		data := clipRequest(t, f, "POST", "/api/rooms/"+host.Room+"/clips", actor.Token, fields, status)
		var clip publicClip
		if status < 400 && (json.Unmarshal(data, &clip) != nil || clip.ID == "" || clip.AutoCut != nil || clip.GroupID != "") {
			t.Fatal(string(data))
		}
		return clip
	}
	key := strings.Repeat("a", 64)
	first := post(host, key, 201)
	f.clock.Add(int64(time.Second))
	if retry := post(host, key, 200); retry.ID != first.ID || retry.UploadedAt != first.UploadedAt {
		t.Fatal("a lost response changed the manual cut")
	}
	post(host, strings.Repeat("b", 64), 409)
	post(host, "", 400)
	other := post(guest, key, 201)
	if other.ID == first.ID || other.Uploader != guest.Member {
		t.Fatal("two seats shared a registration")
	}
	sendClipCommand(t, ws, map[string]any{"type": "delete_clip", "clipId": first.ID})
	readClips(t, ws, func(s receivedClips) bool { return len(s.Clips) == 1 && s.Clips[0].ID == other.ID })
	post(host, key, 404)
}

func TestManualCutCancellation(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	view := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	owner := f.connect(t, guest)
	readState(t, view, host.Member, 2, 2)
	base := "/api/rooms/" + host.Room
	video, err := os.ReadFile("../tests/fixtures/recordings-v1/B.mp4")
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(video)
	fingerprint := sha256.Sum256(digest[:])
	register := func(op, extra string, status int) publicClip {
		t.Helper()
		fields := fmt.Appendf(nil, `{"operationId":%q,"fingerprint":"%x","name":"B.mp4","width":320,"height":180,"duration":60,"size":%d%s}`, op, fingerprint, len(video), extra)
		data := clipRequest(t, f, "POST", base+"/clips", guest.Token, fields, status)
		var clip publicClip
		if status < 400 && (json.Unmarshal(data, &clip) != nil || clip.ID == "") {
			t.Fatal(string(data))
		}
		return clip
	}
	cancel := func(actor admission, op string, status int) {
		t.Helper()
		fields := []byte(`{"operationId":"` + op + `","manualCut":true}`)
		clipRequest(t, f, "POST", base+"/cancel-upload", actor.Token, fields, status)
	}
	cancel(guest, "early", 200)
	register("early", "", 404)
	first := register("lost", "", 201)
	cancel(host, "lost", 200)
	if replay := register("lost", "", 200); replay.ID != first.ID {
		t.Fatal("the host canceled another seat's operation")
	}
	clipRequest(t, f, "POST", base+"/cancel-upload", guest.Token, []byte(`{"operationId":"lost"}`), 403)
	cancel(guest, "lost", 200)
	cancel(guest, "lost", 200)
	register("lost", "", 404)
	transfer := register("started", "", 201)
	sendClipCommand(t, owner, map[string]any{"type": "upload_sources", "clipIds": []string{transfer.ID}})
	readClips(t, view, func(s receivedClips) bool {
		return len(s.Clips) == 1 && s.Clips[0].ID == transfer.ID && s.Clips[0].HasSource
	})
	cancel(guest, "started", 409)
	clipRequest(t, f, "PUT", base+"/clips/"+transfer.ID+"/chunks/0", guest.Token, video, 204)
	sendClipCommand(t, owner, map[string]any{"type": "upload_sources", "clipIds": []string{}})
	readClips(t, view, func(s receivedClips) bool { return len(s.Clips) == 1 && s.Clips[0].Ready[0] && !s.Clips[0].HasSource })
	cancel(guest, "started", 409)
	register("started", "", 200)
	register("watch", `,"autoCut":{"startMs":0,"endMs":60000}`, 201)
	cancel(guest, "watch", 403)
	register("watch", `,"autoCut":{"startMs":0,"endMs":60000}`, 200)
	direct := register("direct", `,"preferDirect":true`, 201)
	for _, source := range []bool{true, false} {
		var ids []string
		if source {
			ids = []string{direct.ID}
		}
		sendClipCommand(t, owner, map[string]any{"type": "upload_sources", "clipIds": ids})
		readClips(t, view, func(s receivedClips) bool {
			return len(s.Clips) == 3 && s.Clips[2].ID == direct.ID && s.Clips[2].HasSource == source
		})
	}
	cancel(guest, "direct", 409)
	register("direct", `,"preferDirect":true`, 200)
}

func TestManualCutAfterQuotaEviction(t *testing.T) {
	video, err := os.ReadFile("../tests/fixtures/recordings-v1/B.mp4")
	if err != nil {
		t.Fatal(err)
	}
	size := int64(len(video))
	fingerprint := testFingerprint(video)
	for _, action := range []string{"cancel", "retry"} {
		t.Run(action, func(t *testing.T) {
			// Only two copies fit. The current clip is protected while viewers need it.
			f := setupWithStorage(t, "", 5*size/2, time.Hour)
			f.clock.Store(int64(time.Second))
			host := f.create(t, "")
			view := f.connect(t, host)
			guest, peer := f.join(t, host, "Guest"), f.join(t, host, "Peer")
			owner := f.connect(t, guest)
			f.connect(t, peer)
			readState(t, view, host.Member, 3, 3)
			base := "/api/rooms/" + host.Room
			register := func(fp string, status int) []byte {
				t.Helper()
				fields := fmt.Appendf(nil, `{"operationId":"selection","fingerprint":%q,"name":"B.mp4","width":320,"height":180,"duration":60,"size":%d}`, fp, size)
				return clipRequest(t, f, "POST", base+"/clips", guest.Token, fields, status)
			}
			cancel := func(status int) {
				t.Helper()
				data := clipRequest(t, f, "POST", base+"/cancel-upload", guest.Token, []byte(`{"operationId":"selection","manualCut":true}`), status)
				var result struct{ Completed *bool }
				if status == 200 && (json.Unmarshal(data, &result) != nil || result.Completed == nil || *result.Completed) {
					t.Fatalf("missing withdrawal confirmation: %s", data)
				}
			}
			active := addClip(t, f, host, size, "B.mp4")
			clipRequest(t, f, "PUT", base+"/clips/"+active.ID+"/chunks/0", host.Token, video, 204)
			register(fingerprint, 201) // Discard the response. Only the room has the new ID.
			first := readArrangement(t, view, func(s snapshot) bool { return len(s.Clips) == 2 }).Clips[1]
			f.clock.Add(int64(2 * time.Second))
			other := addClip(t, f, peer, size, "B.mp4")
			clipRequest(t, f, "PUT", base+"/clips/"+other.ID+"/chunks/0", peer.Token, video, 204)
			state := readArrangement(t, view, func(s snapshot) bool { return len(s.Clips) == 3 && s.Clips[2].Ready[0] })
			if state.ActiveClip != active.ID || !state.Clips[0].Ready[0] || state.Clips[1].ID != first.ID {
				t.Fatalf("quota eviction disrupted playback or the queue: %+v", state.Clips)
			}
			if action == "cancel" {
				cancel(200)
				cancel(200)
				register(fingerprint, 404)
				readClips(t, view, func(s receivedClips) bool {
					return len(s.Clips) == 2 && s.ActiveClip == active.ID && s.Clips[1].ID == other.ID && s.Clips[1].Ready[0]
				})
				return
			}

			register(strings.Repeat("0", 64), 409)
			var retry publicClip
			data := register(fingerprint, 200)
			if json.Unmarshal(data, &retry) != nil || retry.ID != first.ID || retry.UploadedAt != first.UploadedAt || retry.CloudPurged || retry.CloudGen <= first.CloudGen {
				t.Fatalf("retry must resume the original selection: %s", data)
			}
			replayed := register(fingerprint, 200)
			var again publicClip
			if json.Unmarshal(replayed, &again) != nil || again.ID != retry.ID || again.CloudGen != retry.CloudGen {
				t.Fatalf("duplicate retry replaced the pending upload: %s", replayed)
			}
			sendClipCommand(t, owner, map[string]any{"type": "upload_sources", "clipIds": []string{retry.ID}})
			pending := readClips(t, view, func(s receivedClips) bool { return len(s.Clips) == 3 && s.Clips[1].HasSource })
			if !pending.Clips[2].Ready[0] {
				t.Fatal("retry evicted the teammate's copy before the upload began")
			}
			chunk := base + "/clips/" + retry.ID + "/chunks/0"
			clipRequest(t, f, "PUT", chunk, guest.Token, video, 204)
			uploaded := readClips(t, view, func(s receivedClips) bool { return len(s.Clips) == 3 && s.Clips[1].Ready[0] })
			if !uploaded.Clips[0].Ready[0] || !uploaded.Clips[2].CloudPurged {
				t.Fatal("first PUT bypassed quota or evicted the active clip")
			}
			if got := clipRequest(t, f, "GET", chunk, peer.Token, nil, 200); !bytes.Equal(got, video) {
				t.Fatal("teammate received a different cut")
			}
			addClip(t, f, peer, size, "B.mp4")
			readClips(t, view, func(s receivedClips) bool { return len(s.Clips) == 4 && s.Clips[1].CloudPurged })
			cancel(409)
		})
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
