package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"
)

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
