package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

func startAssistantIngest(t *testing.T, f *fixture, room admission, viewer string) ingestAdmission {
	t.Helper()
	input := map[string]any{"name": "小林", "assistant": true}
	if viewer == "" {
		input["pass"] = room.Pass
	}
	body, _ := json.Marshal(input)
	var ing ingestAdmission
	path := "/api/rooms/" + room.Room + "/ingest"
	if viewer == "" {
		resp, err := http.Post(f.url+path, "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != 201 || json.NewDecoder(resp.Body).Decode(&ing) != nil {
			t.Fatalf("tray admission status %d", resp.StatusCode)
		}
	} else {
		data := clipRequest(t, f, "POST", path, viewer, body, 201)
		if err := json.Unmarshal(data, &ing); err != nil {
			t.Fatal(err)
		}
	}
	if ing.Room != room.Room || ing.Member == "" ||
		ing.Token == "" || ing.ClaimToken == "" || ing.ClaimToken == ing.Token || ing.ClaimToken == viewer {
		t.Fatal("missing independent room-bound ingest credentials")
	}
	return ing
}

func claimAs(t *testing.T, f *fixture, viewer admission, claim string, want int) {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"claimToken": claim})
	data := clipRequest(t, f, "POST", "/api/rooms/"+viewer.Room+"/ingest/claim", viewer.Token, body, want)
	if want == 200 {
		var result map[string]string
		if json.Unmarshal(data, &result) != nil || len(result) != 3 || result["room"] != viewer.Room ||
			result["member"] != viewer.Member || result["name"] == "" {
			t.Fatal("claim response should only identify the current seat and its nickname")
		}
	}
}

func TestAssistantIngestKeepsOriginalIdentityAfterGrace(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	view := f.connect(t, host)
	first := f.join(t, host, "Old Seat")
	author := f.connect(t, first)
	readState(t, view, host.Member, 2, 2)
	path := "/api/rooms/" + host.Room
	ing := startAssistantIngest(t, f, host, "")
	before := registerAssistedClip(t, f, ing.admission, "B.mp4", true)
	if before.PreferDirect || before.Uploader != ing.Member || before.UploaderName != "小林" || !before.HasSource {
		t.Fatal("expected a relay source under the tray nickname before any claim")
	}
	claimAs(t, f, first, ing.ClaimToken, 200)
	chunk := before.base + "/chunks/0"
	clipRequest(t, f, "PUT", chunk, ing.Token, before.media, 204)
	if data := clipRequest(t, f, "GET", chunk, host.Token, nil, 200); !bytes.Equal(data, before.media) {
		t.Fatal("claim during upload changed the source")
	}
	clipRequest(t, f, "GET", chunk, ing.Token, nil, 403)
	author.CloseNow()
	readArrangement(t, view, func(s snapshot) bool { return len(s.Members) == 1 && len(s.Clips) == 1 })
	f.clock.Add(int64(reconnectGrace + time.Second))
	claimAs(t, f, first, ing.ClaimToken, 401)
	clipRequest(t, f, "POST", path+"/ingest/pulse", ing.Token, nil, 204)
	during := registerAssistedClip(t, f, ing.admission, "A.mp4", false)
	clipRequest(t, f, "PUT", during.base+"/chunks/0", ing.Token, during.media, 204)
	if during.Uploader != first.Member {
		t.Fatal("closed page lost attribution before rejoining")
	}

	back := f.join(t, host, "Fresh Seat")
	ws := f.connect(t, back)
	readState(t, ws, host.Member, 2, 2)
	for range 2 {
		claimAs(t, f, back, ing.ClaimToken, 409)
	}
	after := registerAssistedClip(t, f, ing.admission, "C.mp4", false)
	clipRequest(t, f, "PUT", after.base+"/chunks/0", ing.Token, after.media, 204)
	state := readArrangement(t, view, func(s snapshot) bool { return len(s.Clips) == 3 && s.Clips[2].Ready[0] })
	if state.Host != host.Member || len(state.Members) != 2 || state.Members[1].Name != "Fresh Seat" || state.Members[1].ID != back.Member {
		t.Fatal("unexpected host, viewing roster or nickname after rejoining")
	}
	for _, c := range state.Clips {
		if c.Uploader != first.Member || c.UploaderName != "小林" || c.Sender != ing.Member || !c.Ready[0] {
			t.Fatal("author and relay sender were not preserved independently")
		}
	}
	if data, _ := json.Marshal(state); bytes.Contains(data, []byte(ing.ClaimToken)) || bytes.Contains(data, []byte(ing.Token)) {
		t.Fatal("credentials in a room snapshot")
	}

	other := addClip(t, f, host, before.Size, "B.mp4")
	for _, cmd := range []map[string]any{
		{"type": "set_discovery_grouping", "groupByDiscovery": true},
		{"type": "delete_clip", "clipId": other.ID},
	} {
		sendClipCommand(t, ws, cmd)
		readClips(t, ws, func(s receivedClips) bool { return s.Type == "error" })
	}
	sendClipCommand(t, ws, map[string]any{"type": "delete_clips", "clipIds": []string{before.ID, during.ID, after.ID}})
	readClips(t, ws, func(s receivedClips) bool { return s.Type == "error" })
	sendClipCommand(t, view, map[string]any{"type": "delete_clips", "clipIds": []string{before.ID, during.ID, after.ID}})
	left := readArrangement(t, view, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].ID == other.ID })
	if left.GroupByDiscovery || left.Host != host.Member {
		t.Fatal("reclaim granted host privileges")
	}
}

func TestAssistantIngestRejectsOtherCredentials(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	guest := f.join(t, host, "玩家")
	readState(t, ws, host.Member, 1, 2)
	base := "/api/rooms/" + host.Room
	bind := []byte(`{"assistant":true,"name":"Other"}`)
	clipRequest(t, f, "POST", base+"/ingest", guest.Token, bind, 401)
	clipRequest(t, f, "POST", base+"/ingest", "wrong", bind, 401)
	f.connect(t, guest)
	readState(t, ws, host.Member, 2, 2)
	ing := startAssistantIngest(t, f, host, guest.Token)
	c := registerAssistedClip(t, f, ing.admission, "A.mp4", true)
	if c.Uploader != guest.Member || c.UploaderName != "玩家" {
		t.Fatal("a connected viewer must bind with the seat's identity")
	}
	for _, tc := range []struct {
		claim string
		want  int
	}{{"", 400}, {"wrong", 403}, {host.Pass, 403}, {ing.Token, 403}, {guest.Token, 403}} {
		claimAs(t, f, guest, tc.claim, tc.want)
	}
	claimAs(t, f, host, ing.ClaimToken, 409)
	claimAs(t, f, ing.admission, ing.ClaimToken, 403)
	f.post(t, base+"/handoff", "", map[string]string{"code": ing.ClaimToken}, 403)
	clipRequest(t, f, "POST", base+"/ingest", ing.Token, bind, 401)
	clipRequest(t, f, "POST", base+"/ingest/pulse", guest.Token, nil, 403)
	clipRequest(t, f, "POST", base+"/ingest/pulse", ing.ClaimToken, nil, 401)
	other := f.create(t, "")
	readState(t, f.connect(t, other), other.Member, 1, 1)
	claimAs(t, f, other, ing.ClaimToken, 403)
	clipRequest(t, f, "POST", base+"/ingest", other.Token, bind, 401)
	legacy := f.post(t, base+"/ingest", "", map[string]string{"name": "Legacy", "pass": host.Pass}, 201)
	clipRequest(t, f, "POST", base+"/clips", legacy.Token, []byte(`{"name":"B.mp4","size":659726,"duration":60,"width":320,"height":180}`), 409)
	readState(t, f.connect(t, legacy), host.Member, 2, 2)
	clipRequest(t, f, "POST", base+"/ingest/pulse", legacy.Token, nil, 403)
	claimAs(t, f, legacy, ing.ClaimToken, 403)
	clipRequest(t, f, "PUT", c.base+"/chunks/0", ing.Token, c.media, 204)
	state := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].Ready[0] })
	if state.Clips[0].Uploader != guest.Member || state.Host != host.Member {
		t.Fatal("an invalid claim changed ownership")
	}
}

func TestAssistantIngestCredentialsExpireWithLastClip(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	base := "/api/rooms/" + host.Room
	previous := startAssistantIngest(t, f, host, "")
	first := registerAssistedClip(t, f, previous.admission, "B.mp4", true)
	clipRequest(t, f, "PUT", first.base+"/chunks/0", previous.Token, first.media, 204)
	clipRequest(t, f, "POST", base+"/leave", previous.Token, nil, 204)
	clipRequest(t, f, "POST", base+"/ingest/pulse", previous.Token, nil, 401)

	next := startAssistantIngest(t, f, host, "")
	second := registerAssistedClip(t, f, next.admission, "B.mp4", false)
	clipRequest(t, f, "PUT", second.base+"/chunks/0", next.Token, second.media, 204)
	unused := startAssistantIngest(t, f, host, "")
	f.clock.Add(int64(assistantLease + time.Second))
	clipRequest(t, f, "POST", base+"/ingest/pulse", next.Token, nil, 401)
	claimAs(t, f, host, unused.ClaimToken, 403)
	guest := f.join(t, host, "Back")
	back := f.connect(t, guest)
	readState(t, back, host.Member, 2, 2)
	claimAs(t, f, guest, previous.ClaimToken, 200)
	readArrangement(t, ws, func(s snapshot) bool {
		return len(s.Clips) == 2 && s.Clips[0].Uploader == guest.Member && s.Clips[1].Uploader == next.Member
	})
	claimAs(t, f, guest, next.ClaimToken, 200)
	readArrangement(t, ws, func(s snapshot) bool {
		return len(s.Clips) == 2 && s.Clips[0].Uploader == guest.Member && s.Clips[1].Uploader == guest.Member
	})
	sendClipCommand(t, back, map[string]any{"type": "delete_clip", "clipId": first.ID})
	readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].ID == second.ID })
	claimAs(t, f, guest, previous.ClaimToken, 403)
	claimAs(t, f, guest, next.ClaimToken, 200)
}

func TestAssistantIngestSharesRelayCapacity(t *testing.T) {
	f := setupWithStorage(t, "", relayRecordingSize(t, "A.mp4", "B.mp4"), 10*time.Millisecond)
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	ing := startAssistantIngest(t, f, host, "")
	first := registerAssistedClip(t, f, ing.admission, "A.mp4", true)
	clipRequest(t, f, "PUT", first.base+"/chunks/0", ing.Token, first.media, 204)
	second := registerAssistedClip(t, f, ing.admission, "B.mp4", true)
	clipRequest(t, f, "PUT", second.base+"/chunks/0", ing.Token, second.media, 204)
	third := startAssistantIngest(t, f, host, "")
	last := registerAssistedClip(t, f, third.admission, "B.mp4", true)
	clipRequest(t, f, "PUT", last.base+"/chunks/0", third.Token, last.media, 204)
	state := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 3 && s.Clips[2].Ready[0] })
	if state.Clips[0].CloudPurged || !state.Clips[1].CloudPurged || state.Clips[1].PurgeReason != "evicted" || state.Clips[2].CloudPurged {
		t.Fatal("expected the idle copy to be evicted while the playing clip and the new arrival stay available")
	}
	path := "/api/rooms/" + host.Room + "/clips"
	clipRequest(t, f, "POST", path, ing.Token, []byte(`{"name":"B.mp4","size":2000000001,"duration":60,"width":320,"height":180}`), http.StatusRequestEntityTooLarge)
}

func TestAssistantRelayPressureWhileWaitingForChunk(t *testing.T) {
	for _, mode := range []string{"upload", "restore", "expired"} {
		t.Run(mode, func(t *testing.T) {
			f := setupWithStorage(t, "", relayRecordingSize(t, "A.mp4", "B.mp4"), 10*time.Millisecond)
			host := f.create(t, "")
			ws := f.connect(t, host)
			readState(t, ws, host.Member, 1, 1)
			ing := startAssistantIngest(t, f, host, "")
			first := registerAssistedClip(t, f, ing.admission, "A.mp4", false)
			clipRequest(t, f, "PUT", first.base+"/chunks/0", ing.Token, first.media, 204)
			next := registerAssistedClip(t, f, ing.admission, "B.mp4", false)
			base := "/api/rooms/" + host.Room
			switch mode {
			case "restore":
				clipRequest(t, f, "POST", base+"/leave", ing.Token, nil, 204)
				ing = startAssistantIngest(t, f, host, "")
				body, _ := json.Marshal(map[string]string{"fingerprint": next.fingerprint})
				clipRequest(t, f, "POST", next.base+"/restore", ing.Token, body, 200)
			case "expired":
				f.clock.Add(int64(assistantLease + time.Second))
				clipRequest(t, f, "POST", base+"/ingest/pulse", ing.Token, nil, 401)
				addClip(t, f, host, relayRecordingSize(t, "B.mp4"), "B.mp4")
				state := readArrangement(t, ws, func(s snapshot) bool { return len(s.Clips) == 3 })
				if state.Clips[0].CloudPurged || !state.Clips[1].CloudPurged {
					t.Fatal("expired transfer did not release its reservation")
				}
				return
			}
			t.Run("quota", func(t *testing.T) {
				expectRelayFull(t, f, host)
			})
			chunk := next.base + "/chunks/0"
			clipRequest(t, f, "PUT", chunk, ing.Token, next.media, 204)
			sendClipCommand(t, ws, map[string]any{"type": "select_clip", "clipId": next.ID})
			readArrangement(t, ws, func(s snapshot) bool { return s.ActiveClip == next.ID && s.DownloadFocus == next.ID })
			if data := clipRequest(t, f, "GET", chunk, host.Token, nil, 200); !bytes.Equal(data, next.media) {
				t.Fatal("waiting assistant clip did not reach viewer intact")
			}
		})
	}
}

func TestAssistantPulseDoesNotExtendRoomLifetime(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	readState(t, f.connect(t, host), host.Member, 1, 1)
	ing := startAssistantIngest(t, f, host, "")
	path := "/api/rooms/" + host.Room + "/ingest/pulse"
	for at := time.Minute; at < idleTimeout; at += time.Minute {
		f.clock.Add(int64(time.Minute))
		clipRequest(t, f, "POST", path, ing.Token, nil, 204)
	}
	f.clock.Add(int64(time.Minute))
	clipRequest(t, f, "POST", path, ing.Token, nil, 404)
	claimAs(t, f, host, ing.ClaimToken, 404)
}

func TestAssistantIngestRevocationInterruptsWriterAndAllowsRestore(t *testing.T) {
	for _, action := range []string{"leave", "expire"} {
		t.Run(action, func(t *testing.T) {
			f := setup(t, "")
			host := f.create(t, "")
			view := f.connect(t, host)
			guest := f.join(t, host, "Guest")
			f.connect(t, guest)
			readState(t, view, host.Member, 2, 2)
			ing := startAssistantIngest(t, f, host, guest.Token)
			clip := registerAssistedClip(t, f, ing.admission, "B.mp4", true)
			chunk := clip.base + "/chunks/0"
			checkStopped := stalledPut(t, f, chunk, ing.Token, clip.media)
			base := "/api/rooms/" + host.Room
			if action == "leave" {
				clipRequest(t, f, "POST", base+"/leave", ing.Token, nil, 204)
			} else {
				f.clock.Add(int64(assistantLease + time.Second))
			}
			clipRequest(t, f, "POST", base+"/ingest/pulse", ing.Token, nil, 401)
			checkStopped()
			clipRequest(t, f, "PUT", chunk, ing.Token, clip.media, 401)
			revoked := readArrangement(t, view, func(s snapshot) bool {
				return len(s.Clips) == 1 && s.Clips[0].Interrupted
			})
			if revoked.UploadFocus != "" || revoked.Clips[0].HasSource || revoked.Clips[0].Ready[0] {
				t.Fatal("revoked ingest left a source, upload permit or partial chunk")
			}
			next := startAssistantIngest(t, f, host, guest.Token)
			clipRequest(t, f, "PUT", chunk, next.Token, clip.media, 403)
			claimAs(t, f, guest, ing.ClaimToken, 200)
			clipRequest(t, f, "PUT", chunk, guest.Token, clip.media, 403)
			source, _ := json.Marshal(map[string]string{"fingerprint": clip.fingerprint})
			clipRequest(t, f, "POST", clip.base+"/restore", guest.Token, source, 200)
			clipRequest(t, f, "PUT", chunk, guest.Token, clip.media, 204)
			if data := clipRequest(t, f, "GET", chunk, host.Token, nil, 200); !bytes.Equal(data, clip.media) {
				t.Fatal("recovery did not replace the incomplete chunk")
			}
		})
	}
}

func TestAssistantIngestConcurrentClaimsInFullRoom(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	view := f.connect(t, host)
	var viewers []admission
	for range maxMembers - 1 {
		guest := f.join(t, host, "Guest")
		f.connect(t, guest)
		viewers = append(viewers, guest)
	}
	readState(t, view, host.Member, maxMembers, maxMembers)
	ing := startAssistantIngest(t, f, host, "")
	type claimResult struct {
		member string
		status int
		err    error
	}
	responses := make(chan claimResult, 2)
	body, _ := json.Marshal(map[string]string{"claimToken": ing.ClaimToken})
	for _, guest := range viewers[:2] {
		req, err := http.NewRequestWithContext(t.Context(), "POST", f.url+"/api/rooms/"+host.Room+"/ingest/claim", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+guest.Token)
		req.Header.Set("Content-Type", "application/json")
		go func() {
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				responses <- claimResult{err: err}
				return
			}
			res.Body.Close()
			responses <- claimResult{member: guest.Member, status: res.StatusCode}
		}()
	}
	a, b := <-responses, <-responses
	if a.err != nil || b.err != nil {
		t.Fatalf("claim requests failed: %v, %v", a.err, b.err)
	}
	if b.status == 200 {
		a, b = b, a
	}
	if a.status != 200 || b.status != 409 {
		t.Fatalf("expected one owner and one conflict, got %d, %d", a.status, b.status)
	}
	clip := registerAssistedClip(t, f, ing.admission, "A.mp4", false)
	current := readArrangement(t, view, func(s snapshot) bool { return len(s.Clips) == 1 })
	if clip.Uploader != a.member || len(current.Members) != maxMembers || current.Host != host.Member {
		t.Fatal("a competing claim moved the seat, host or author")
	}
}

func TestAssistantIngestClaimPreservesActiveMemberNickname(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	view := f.connect(t, host)
	readState(t, view, host.Member, 1, 1)

	// 1. Host claiming an unclaimed tray ingest keeps the host nickname.
	hostIng := startAssistantIngest(t, f, host, "")
	hostClip := registerAssistedClip(t, f, hostIng.admission, "A.mp4", true)
	clipRequest(t, f, "PUT", hostClip.base+"/chunks/0", hostIng.Token, hostClip.media, 204)
	claimAs(t, f, host, hostIng.ClaimToken, 200)
	state := readArrangement(t, view, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].Uploader == host.Member })
	if state.Members[0].Name != "Host" {
		t.Fatalf("host nickname overwritten: %q", state.Members[0].Name)
	}

	// 2. A teammate who already owns a clip keeps their nickname when claiming an ingest.
	mate := f.join(t, host, "Teammate")
	mateWS := f.connect(t, mate)
	readState(t, mateWS, host.Member, 2, 2)
	mateOwn := addClip(t, f, mate, hostClip.Size, "B.mp4")
	mateIng := startAssistantIngest(t, f, host, "")
	mateClip := registerAssistedClip(t, f, mateIng.admission, "B.mp4", false)
	clipRequest(t, f, "PUT", mateClip.base+"/chunks/0", mateIng.Token, mateClip.media, 204)
	claimAs(t, f, mate, mateIng.ClaimToken, 200)
	state = readArrangement(t, view, func(s snapshot) bool {
		return len(s.Clips) == 3 && s.Clips[2].Uploader == mate.Member
	})
	if state.Members[1].Name != "Teammate" || state.Clips[1].ID != mateOwn.ID {
		t.Fatalf("existing teammate nickname overwritten: %+v", state.Members[1])
	}

	// 3. An offline owner cannot be displaced by a different claimant.
	orig := f.join(t, host, "Original")
	origWS := f.connect(t, orig)
	readState(t, origWS, host.Member, 3, 3)
	readState(t, view, host.Member, 3, 3)
	origIng := startAssistantIngest(t, f, host, "")
	origClip := registerAssistedClip(t, f, origIng.admission, "A.mp4", false)
	claimAs(t, f, orig, origIng.ClaimToken, 200)
	origWS.CloseNow()
	readState(t, view, host.Member, 2, 2)

	other := f.join(t, host, "OtherViewer")
	otherWS := f.connect(t, other)
	readState(t, otherWS, host.Member, 3, 3)
	claimAs(t, f, other, origIng.ClaimToken, 409)
	state = readState(t, view, host.Member, 3, 3)
	if len(state.Clips) != 4 || state.Clips[3].ID != origClip.ID || state.Clips[3].Uploader != orig.Member {
		t.Fatal("a different claimant inherited the original uploader's rights")
	}
	for _, member := range state.Members {
		if member.ID == other.Member && member.Name != "OtherViewer" {
			t.Fatalf("claimant nickname overwritten while original owner offline: %q", member.Name)
		}
	}
}
