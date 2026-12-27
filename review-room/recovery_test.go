package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

func TestMissingFingerprintCannotProveCachedBytesWrong(t *testing.T) {
	f := setup(t, "")
	owner := f.create(t, "")
	ws := f.connect(t, owner)
	readState(t, ws, owner.Member, 1, 1)
	c := addClip(t, f, owner, 7, "legacy.mp4")
	path := "/api/rooms/" + owner.Room + "/clips/" + c.ID + "/verify"
	source := []byte(`{"fingerprint":"6455fdbbfa26ebe6055c3d8d388d3118da0533ed8847db78ec310a2c88b8fdef"}`)
	clipRequest(t, f, http.MethodPost, path, owner.Token, source, http.StatusConflict)
}

func TestDelayedSourceUpdatePreservesNextRestore(t *testing.T) {
	f := setup(t, "")
	owner := f.create(t, "")
	host := f.connect(t, owner)
	peer := f.join(t, owner, "Bravo")
	ws := f.connect(t, peer)
	viewer := f.join(t, owner, "Charlie")
	receiver := f.connect(t, viewer)
	readState(t, ws, owner.Member, 3, 3)
	const fingerprint = "6455fdbbfa26ebe6055c3d8d388d3118da0533ed8847db78ec310a2c88b8fdef"
	source, _ := json.Marshal(map[string]string{"fingerprint": fingerprint})
	path := "/api/rooms/" + owner.Room + "/clips"
	var ids []string
	for _, name := range []string{"first.mp4", "second.mp4"} {
		fields, _ := json.Marshal(map[string]any{
			"name": name, "size": 7, "duration": 1, "width": 640, "height": 360, "fingerprint": fingerprint,
		})
		var c receivedClip
		if err := json.Unmarshal(clipRequest(t, f, http.MethodPost, path, owner.Token, fields, 201), &c); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, c.ID)
	}
	sendClipCommand(t, host, map[string]any{"type": "upload_sources", "clipIds": ids})
	readClips(t, ws, func(s receivedClips) bool { return len(s.Clips) == 2 && s.Clips[0].HasSource && s.Clips[1].HasSource })
	host.CloseNow()
	readClips(t, ws, func(s receivedClips) bool {
		return len(s.Clips) == 2 && s.Clips[0].Interrupted && s.Clips[1].Interrupted
	})

	// The second HTTP claim can reach the server before the first WebSocket announcement.
	for _, id := range ids {
		clipRequest(t, f, http.MethodPost, path+"/"+id+"/restore", peer.Token, source, 200)
	}
	for i, id := range ids {
		sendClipCommand(t, ws, map[string]any{"type": "upload_sources", "clipId": id, "clipIds": ids[:i+1]})
		sendClipCommand(t, ws, map[string]any{"type": "media_progress", "clipId": id, "progress": 1})
	}
	sendClipCommand(t, ws, map[string]any{"type": "ping"})
	readPlayback(t, ws, func(msg playbackMessage) bool { return msg.Type == "pong" })
	for _, id := range ids {
		clipRequest(t, f, http.MethodPut, path+"/"+id+"/chunks/0", peer.Token, []byte("last123"), 204)
	}
	for _, id := range ids {
		expectClipFocus(t, receiver, ids[0], "", id)
		chunk := path + "/" + id + "/chunks/0"
		if got := clipRequest(t, f, http.MethodGet, chunk, viewer.Token, nil, 200); string(got) != "last123" {
			t.Fatal("viewer could not read both restored clips")
		}
		sendClipCommand(t, receiver, map[string]any{"type": "media_progress", "clipId": id, "progress": 1})
	}
}

func TestAnotherMemberCanVerifyAndRestoreInterruptedClip(t *testing.T) {
	for _, direct := range []bool{true, false} {
		t.Run(map[bool]string{true: "direct", false: "relay"}[direct], func(t *testing.T) {
			f := setup(t, "")
			owner := f.create(t, "")
			hostWS := f.connect(t, owner)
			peer := f.join(t, owner, "Peer")
			ws := f.connect(t, peer)
			readState(t, ws, owner.Member, 2, 2)
			const fingerprint = "6455fdbbfa26ebe6055c3d8d388d3118da0533ed8847db78ec310a2c88b8fdef"
			source, _ := json.Marshal(map[string]string{"fingerprint": fingerprint})
			wrong, _ := json.Marshal(map[string]string{"fingerprint": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"})
			fields, _ := json.Marshal(map[string]any{
				"name": "rejoin.mp4", "size": 7, "duration": 1, "width": 640, "height": 360,
				"fingerprint": fingerprint, "preferDirect": direct,
			})
			path := "/api/rooms/" + owner.Room + "/clips"
			var c receivedClip
			if err := json.Unmarshal(clipRequest(t, f, http.MethodPost, path, owner.Token, fields, 201), &c); err != nil {
				t.Fatal(err)
			}
			path += "/" + c.ID
			sendClipCommand(t, hostWS, map[string]any{"type": "upload_sources", "clipIds": []string{c.ID}})
			readClips(t, ws, func(s receivedClips) bool { return len(s.Clips) == 1 && s.Clips[0].HasSource })
			clipRequest(t, f, http.MethodPost, path+"/verify", "unrelated", source, 401)
			clipRequest(t, f, http.MethodPost, path+"/verify", peer.Token, wrong, 422)
			clipRequest(t, f, http.MethodPost, path+"/verify", peer.Token, source, 204)
			clipRequest(t, f, http.MethodPost, path+"/source", peer.Token, source, 403)
			clipRequest(t, f, http.MethodPost, path+"/restore", peer.Token, source, 409)
			hostWS.CloseNow()
			readClips(t, ws, func(s receivedClips) bool { return len(s.Clips) == 1 && s.Clips[0].Interrupted })
			clipRequest(t, f, http.MethodPost, path+"/verify", owner.Token, source, 409)
			clipRequest(t, f, http.MethodPost, path+"/restore", peer.Token, wrong, 409)
			var restored publicClip
			if err := json.Unmarshal(clipRequest(t, f, http.MethodPost, path+"/restore", peer.Token, source, 200), &restored); err != nil {
				t.Fatal(err)
			}
			if restored.ID != c.ID || restored.Uploader != owner.Member || restored.Sender != peer.Member || restored.Interrupted || restored.PreferDirect || !restored.HasSource {
				t.Fatalf("restored copy changed the queue or did not hand over the relay: %+v", restored)
			}
			other := f.join(t, peer, "Viewer")
			backup := f.connect(t, other)
			clipRequest(t, f, http.MethodPost, path+"/restore", other.Token, source, 409)
			f.clock.Add(int64(reconnectGrace + time.Second))
			clipRequest(t, f, http.MethodPost, path+"/restore", other.Token, source, 200)
			sendClipCommand(t, backup, map[string]any{"type": "upload_sources", "clipIds": []string{c.ID}})
			sendClipCommand(t, backup, map[string]any{"type": "ping"})
			readPlayback(t, backup, func(msg playbackMessage) bool { return msg.Type == "pong" })
			f.clock.Add(int64(reconnectGrace + time.Second))
			clipRequest(t, f, http.MethodPost, path+"/restore", peer.Token, source, 409)
			clipRequest(t, f, http.MethodPut, path+"/chunks/0", other.Token, []byte("last123"), 204)
			if data := clipRequest(t, f, http.MethodGet, path+"/chunks/0", peer.Token, nil, 200); string(data) != "last123" {
				t.Fatal("restored clip unavailable")
			}
		})
	}
}

// A registration and its WebSocket source announcement can be separated
// by another member's entire registration. A later source must not start
// a background upload that is immediately canceled by the first source.
func TestConcurrentRegistrationsAwaitEarlierSource(t *testing.T) {
	for _, outcome := range []string{"confirmed", "lost", "left", "other room", "direct"} {
		t.Run(outcome, func(t *testing.T) {
			f := setup(t, "")
			first := f.create(t, "")
			ws := f.connect(t, first)
			second := f.join(t, first, "Second")
			view := f.connect(t, second)
			readState(t, view, first.Member, 2, 2)
			metadata, _ := json.Marshal(map[string]any{
				"name": "opening.mp4", "size": 7, "width": 1920, "height": 1080, "duration": 2,
				"fingerprint":  "6455fdbbfa26ebe6055c3d8d388d3118da0533ed8847db78ec310a2c88b8fdef",
				"preferDirect": outcome == "direct",
			})
			path := "/api/rooms/" + first.Room
			body := clipRequest(t, f, http.MethodPost, path+"/clips", first.Token, metadata, http.StatusCreated)
			var opening receivedClip
			if err := json.Unmarshal(body, &opening); err != nil {
				t.Fatal(err)
			}
			later := addClip(t, f, second, 4, "later.mp4")
			state := readArrangement(t, view, func(s snapshot) bool { return len(s.Clips) == 2 })
			if outcome == "direct" {
				if state.Clips[0].Interrupted {
					t.Fatal("a new direct registration was offered for recovery before its source could be announced")
				}
				if state.UploadFocus != later.ID {
					t.Fatal("waiting for a direct source blocked an unrelated relay upload")
				}
				return
			}
			if state.UploadFocus != "" || state.DownloadFocus != "" || state.Clips[0].HasSource || state.Clips[0].Interrupted {
				t.Fatal("later registration started or first source reported interrupted before confirmation")
			}
			switch outcome {
			case "confirmed":
				sendClipCommand(t, ws, map[string]any{"type": "upload_sources", "clipIds": []string{opening.ID}})
				expectClipFocus(t, view, opening.ID, opening.ID, opening.ID)
			case "lost":
				f.clock.Add(int64(2 * time.Second))
				next := readArrangement(t, view, func(s snapshot) bool { return s.UploadFocus == later.ID })
				if !next.Clips[0].Interrupted {
					t.Fatal("lost registration did not release the upload turn and mark the source missing")
				}
			case "left":
				clipRequest(t, f, http.MethodPost, path+"/leave", first.Token, nil, http.StatusNoContent)
				readArrangement(t, view, func(s snapshot) bool { return s.UploadFocus == later.ID })
			case "other room":
				other := f.create(t, "")
				viewer := f.connect(t, other)
				readState(t, viewer, other.Member, 1, 1)
				video := addClip(t, f, other, 4, "other.mp4")
				readArrangement(t, viewer, func(s snapshot) bool { return s.UploadFocus == video.ID })
			}
		})
	}
}

func TestUploadResumesMissingChunksAndReloadedUploaderCanFetchCompletedClip(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	const fingerprint = "6455fdbbfa26ebe6055c3d8d388d3118da0533ed8847db78ec310a2c88b8fdef"
	fields := map[string]any{
		"name": "fight.mp4", "size": chunkBytes + 7, "duration": 2.5,
		"width": 1920, "height": 1080, "fingerprint": fingerprint,
	}
	metadata, _ := json.Marshal(fields)
	path := "/api/rooms/" + host.Room + "/clips"
	var clip receivedClip
	body := clipRequest(t, f, http.MethodPost, path, host.Token, metadata, http.StatusCreated)
	if err := json.Unmarshal(body, &clip); err != nil {
		t.Fatal(err)
	}
	sendClipCommand(t, ws, map[string]any{"type": "upload_sources", "clipIds": []string{clip.ID}})
	expectClipFocus(t, ws, clip.ID, clip.ID, "")
	path += "/" + clip.ID
	first := bytes.Repeat([]byte("APEX"), chunkBytes/4)
	clipRequest(t, f, http.MethodPut, path+"/chunks/0", host.Token, first, http.StatusNoContent)
	ws.CloseNow()

	// In-place reconnect still has a File reference, so only the second index is missing.
	reconnected := f.connect(t, host, clip.ID)
	frames := readClips(t, reconnected, func(state receivedClips) bool { return len(state.Clips) == 1 })
	got := frames.Clips[0]
	if !got.HasSource || got.Interrupted || !got.Ready[0] || got.Ready[1] {
		t.Fatalf("reconnect lost the upload source or committed bitmap: %+v", got)
	}
	reconnected.CloseNow()

	// A document reload has no File reference. The old bitmap remains resumable.
	reloaded := f.connect(t, host)
	frames = readClips(t, reloaded, func(state receivedClips) bool { return len(state.Clips) == 1 })
	if got = frames.Clips[0]; got.HasSource || !got.Interrupted || !got.Ready[0] || got.Ready[1] {
		t.Fatalf("reload did not interrupt the incomplete upload: %+v", got)
	}

	clipRequest(t, f, http.MethodPut, path+"/chunks/1", host.Token, []byte("last123"), http.StatusConflict)
	clipRequest(t, f, http.MethodPost, path+"/source", host.Token, []byte(`{"fingerprint":"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"}`), http.StatusConflict)
	resume, _ := json.Marshal(map[string]string{"fingerprint": fingerprint})
	clipRequest(t, f, http.MethodPost, path+"/source", host.Token, resume, http.StatusNoContent)
	sendClipCommand(t, reloaded, map[string]any{"type": "upload_sources", "clipIds": []string{clip.ID}})
	expectClipFocus(t, reloaded, clip.ID, clip.ID, "")
	clipRequest(t, f, http.MethodPut, path+"/chunks/1", host.Token, []byte("last123"), http.StatusNoContent)
	reloaded.CloseNow()

	// Completed video can be downloaded by its own uploader after losing the File.
	completed := f.connect(t, host)
	expectClipFocus(t, completed, clip.ID, "", clip.ID)
	if got := clipRequest(t, f, http.MethodGet, path+"/chunks/0", host.Token, nil, http.StatusOK); !bytes.Equal(got, first) {
		t.Fatal("resuming changed the already committed chunk")
	}
	guest := f.join(t, host, "Guest")
	guestWS := f.connect(t, guest)
	readState(t, guestWS, host.Member, 2, 2)
	clipRequest(t, f, http.MethodPost, path+"/source", guest.Token, resume, http.StatusForbidden)
}
