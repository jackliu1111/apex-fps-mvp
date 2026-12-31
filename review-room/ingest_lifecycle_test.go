package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func relayRecordingSize(t *testing.T, names ...string) int64 {
	t.Helper()
	var total int64
	for _, name := range names {
		info, err := os.Stat(filepath.Join("..", "tests", "fixtures", "recordings-v1", name))
		if err != nil {
			t.Fatal(err)
		}
		total += info.Size()
	}
	return total
}

func expectRelayFull(t *testing.T, f *fixture, host admission) {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"name": "B.mp4", "size": relayRecordingSize(t, "B.mp4"), "width": 320, "height": 180, "duration": 60})
	clipRequest(t, f, "POST", "/api/rooms/"+host.Room+"/clips", host.Token, body, 507)
}

func TestAssistantRestoreWaitingForPreviousUpload(t *testing.T) {
	f := setupWithStorage(t, "", relayRecordingSize(t, "A.mp4", "B.mp4"), 10*time.Millisecond)
	host := f.create(t, "")
	view := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	ws := f.connect(t, guest)
	readState(t, view, host.Member, 2, 2)
	path := "/api/rooms/" + host.Room
	first := startAssistantIngest(t, f, host, guest.Token)
	b := registerAssistedClip(t, f, first.admission, "B.mp4", false)
	chunk := b.base + "/chunks/0"
	clipRequest(t, f, "PUT", chunk, first.Token, b.media, 204)
	clipRequest(t, f, "POST", path+"/leave", first.Token, nil, 204)
	for _, viewer := range []admission{host, guest} {
		if data := clipRequest(t, f, "GET", chunk, viewer.Token, nil, 200); !bytes.Equal(data, b.media) {
			t.Fatal("initial download differs from B.mp4")
		}
	}
	done := map[string]any{"type": "media_progress", "progress": 1, "clipId": b.ID, "route": "relay"}
	sendClipCommand(t, view, done)
	sendClipCommand(t, ws, done)
	readArrangement(t, view, func(s snapshot) bool {
		return len(s.Clips) == 1 && s.Clips[0].Progress[host.Member] == 1 && s.Clips[0].Progress[guest.Member] == 1
	})
	f.clock.Add(int64(defaultAutoPurgeDelay + time.Second))
	readArrangement(t, view, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].CloudPurged })
	late := f.join(t, host, "Late")
	f.connect(t, late)
	readState(t, view, host.Member, 3, 3)
	ing := startAssistantIngest(t, f, host, guest.Token)
	a := registerAssistedClip(t, f, ing.admission, "A.mp4", false)
	sendClipCommand(t, view, map[string]any{"type": "select_clip", "clipId": a.ID})
	readArrangement(t, view, func(s snapshot) bool { return s.ActiveClip == a.ID && s.UploadFocus == a.ID })
	source, _ := json.Marshal(map[string]string{"fingerprint": b.fingerprint})
	var restoring publicClip
	if err := json.Unmarshal(clipRequest(t, f, "POST", b.base+"/restore", ing.Token, source, 200), &restoring); err != nil {
		t.Fatal(err)
	}
	if restoring.Sender != ing.Member || restoring.Uploader != guest.Member || restoring.Uploader == restoring.Sender || restoring.CloudGen <= b.CloudGen {
		t.Fatal("restore must keep the author separate from the new assistant session and renew the cache generation")
	}
	t.Logf("helper restore retained author and independent sender, generation %d->%d", b.CloudGen, restoring.CloudGen)
	// Same helper submits a manual restore while another delivery holds its lane.
	for range 3 {
		clipRequest(t, f, "PUT", chunk, ing.Token, b.media, 409)
		f.clock.Add(int64(15 * time.Second))
		clipRequest(t, f, "POST", path+"/ingest/pulse", ing.Token, nil, 204)
	}
	expectRelayFull(t, f, host)
	clipRequest(t, f, "PUT", a.base+"/chunks/0", ing.Token, a.media, 204)
	clipRequest(t, f, "PUT", chunk, ing.Token, b.media, 204)
	sendClipCommand(t, view, map[string]any{"type": "select_clip", "clipId": b.ID})
	readArrangement(t, view, func(s snapshot) bool { return s.ActiveClip == b.ID && s.DownloadFocus == b.ID })
	if data := clipRequest(t, f, "GET", chunk, late.Token, nil, 200); !bytes.Equal(data, b.media) {
		t.Fatal("late viewer did not receive the original B.mp4")
	}
}

func TestAssistantAbandonedFirstRegistrationReleasesDiskUnderPressure(t *testing.T) {
	f := setupWithStorage(t, "", relayRecordingSize(t, "B.mp4"), 10*time.Millisecond)
	first := f.create(t, "")
	observer := f.connect(t, first)
	readState(t, observer, first.Member, 1, 1)
	ing := startAssistantIngest(t, f, first, "")
	lost := registerAssistedClip(t, f, ing.admission, "B.mp4", false)
	readArrangement(t, observer, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].HasSource })
	f.clock.Add(int64(assistantLease + time.Second))
	clipRequest(t, f, "POST", "/api/rooms/"+first.Room+"/ingest/pulse", ing.Token, nil, 401)
	readArrangement(t, observer, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].Interrupted })
	// A replacement assistant accepts the pending restore but disappears
	// before its first chunk. A pulse extends the lease, not the room's life.
	path := "/api/rooms/" + first.Room
	source, _ := json.Marshal(map[string]string{"fingerprint": lost.fingerprint})
	restorer := startAssistantIngest(t, f, first, "")
	clipRequest(t, f, "POST", lost.base+"/restore", restorer.Token, source, 200)
	readArrangement(t, observer, func(s snapshot) bool {
		return len(s.Clips) == 1 && s.UploadFocus == lost.ID && s.Clips[0].Sender == restorer.Member
	})
	f.clock.Add(int64(assistantLease - time.Second))
	clipRequest(t, f, "POST", path+"/ingest/pulse", restorer.Token, nil, 204)
	f.clock.Add(int64(2 * time.Second))
	expectRelayFull(t, f, first)
	f.clock.Add(int64(assistantLease))
	clipRequest(t, f, "POST", path+"/ingest/pulse", restorer.Token, nil, 401)
	readArrangement(t, observer, func(s snapshot) bool {
		return len(s.Clips) == 1 && s.UploadFocus == "" && s.Clips[0].Interrupted && !s.Clips[0].HasSource
	})
	second := f.create(t, "")
	next := f.connect(t, second)
	readState(t, next, second.Member, 1, 1)
	newIngest := startAssistantIngest(t, f, second, "")
	c := registerAssistedClip(t, f, newIngest.admission, "B.mp4", false)
	clipRequest(t, f, "PUT", c.base+"/chunks/0", newIngest.Token, c.media, 204)
	current := readArrangement(t, observer, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].CloudPurged })
	if current.Clips[0].ID != lost.ID || current.Clips[0].PurgeReason != "evicted" {
		t.Fatal("abandoned metadata must stay in the playlist")
	}
	clipRequest(t, f, "POST", "/api/rooms/"+second.Room+"/leave", newIngest.Token, nil, 204)
	clipRequest(t, f, "POST", "/api/rooms/"+second.Room+"/leave", second.Token, nil, 204)
	clipRequest(t, f, "POST", "/api/rooms/"+second.Room+"/ingest/pulse", newIngest.Token, nil, 404)
	clipRequest(t, f, "POST", lost.base+"/restore", first.Token, source, 200)
	clipRequest(t, f, "PUT", lost.base+"/chunks/0", first.Token, lost.media, 204)
	checkRemoved(t, filepath.Join(f.root, second.Room))
}

func TestAssistantDisconnectDelaysRelayPurge(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	view := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	ws := f.connect(t, guest)
	readState(t, view, host.Member, 2, 2)
	path := "/api/rooms/" + host.Room
	ing := startAssistantIngest(t, f, host, guest.Token)
	b := registerAssistedClip(t, f, ing.admission, "B.mp4", false)
	chunk := b.base + "/chunks/0"
	clipRequest(t, f, "PUT", chunk, ing.Token, b.media, 204)
	checkB := func(v admission) {
		t.Helper()
		if data := clipRequest(t, f, "GET", chunk, v.Token, nil, 200); !bytes.Equal(data, b.media) {
			t.Fatal("download differs from B.mp4")
		}
	}
	checkB(host)
	checkB(guest)
	done := map[string]any{"type": "media_progress", "progress": 1, "clipId": b.ID, "route": "relay"}
	bothReady := func(s snapshot) bool {
		return len(s.Clips) == 1 && s.Clips[0].Progress[host.Member] == 1 && s.Clips[0].Progress[guest.Member] == 1
	}
	sendClipCommand(t, view, done)
	sendClipCommand(t, ws, done)
	readArrangement(t, view, bothReady)
	f.clock.Add(int64(4 * time.Second))
	ws.CloseNow()
	readArrangement(t, view, func(s snapshot) bool {
		return len(s.Members) == 1 && len(s.Clips) == 1 && !s.Clips[0].CloudPurged
	})
	f.clock.Add(int64(6 * time.Second))
	clipRequest(t, f, "POST", path+"/ingest/pulse", ing.Token, nil, 204)
	back := f.connect(t, guest)
	readState(t, back, host.Member, 2, 2)
	checkB(guest)
	sendClipCommand(t, back, done)
	readArrangement(t, view, bothReady)
	f.clock.Add(int64(6 * time.Second))
	cleaned := readArrangement(t, view, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].CloudPurged })
	if cleaned.Clips[0].PurgeReason != "all_downloaded" || cleaned.Clips[0].ID != b.ID || cleaned.Clips[0].Uploader != guest.Member {
		t.Fatal("relay cleanup lost per-clip ownership")
	}
	clipRequest(t, f, "GET", chunk, guest.Token, nil, 404)
	files, err := os.ReadDir(filepath.Join(f.root, host.Room))
	if err != nil || len(files) != 0 {
		t.Fatalf("relay files after cleanup: %v error: %v", files, err)
	}
}

func TestAssistantKeepsReceivedChunksAcrossRestorerDepartures(t *testing.T) {
	info, err := os.Stat(filepath.Join("..", "site", "demo-apex-clip.mp4"))
	if err != nil {
		t.Fatal(err)
	}
	f := setupWithStorage(t, "", info.Size(), 10*time.Millisecond)
	host := f.create(t, "")
	view := f.connect(t, host)
	guest := f.join(t, host, "Guest")
	f.connect(t, guest)
	readState(t, view, host.Member, 2, 2)
	path := "/api/rooms/" + host.Room
	origin := startAssistantIngest(t, f, host, guest.Token)
	c := registerAssistedClip(t, f, origin.admission, "demo-apex-clip.mp4", false)
	if len(c.Ready) != 2 {
		t.Fatal("test requires a real two-chunk recording")
	}
	chunks := c.base + "/chunks/"
	clipRequest(t, f, "PUT", chunks+"0", origin.Token, c.media[:chunkBytes], 204)
	f.clock.Add(int64(assistantLease + time.Second))
	clipRequest(t, f, "POST", path+"/ingest/pulse", origin.Token, nil, 401)
	interrupted := func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].Interrupted }
	readArrangement(t, view, interrupted)
	expectRelayFull(t, f, host)
	if data := clipRequest(t, f, "GET", chunks+"0", host.Token, nil, 200); !bytes.Equal(data, c.media[:chunkBytes]) {
		t.Fatal("capacity pressure discarded a valid chunk of the selected clip")
	}
	source, _ := json.Marshal(map[string]string{"fingerprint": c.fingerprint})
	for i := 0; i <= maxIngestsPerRoom; i++ {
		restorer := startAssistantIngest(t, f, host, guest.Token)
		var out publicClip
		if err := json.Unmarshal(clipRequest(t, f, "POST", c.base+"/restore", restorer.Token, source, 200), &out); err != nil {
			t.Fatal(err)
		}
		if out.ID != c.ID || out.CloudGen != c.CloudGen || len(out.Ready) != 2 || !out.Ready[0] || out.Ready[1] || out.Sender != restorer.Member || out.Uploader != guest.Member {
			t.Fatal("recovery lost the confirmed chunk, original author or playlist entry")
		}
		if i == maxIngestsPerRoom {
			clipRequest(t, f, "PUT", chunks+"1", restorer.Token, c.media[chunkBytes:], 204)
			if data := clipRequest(t, f, "GET", chunks+"1", host.Token, nil, 200); !bytes.Equal(data, c.media[chunkBytes:]) {
				t.Fatal("restored tail differs from original")
			}
		}
		clipRequest(t, f, "POST", path+"/leave", restorer.Token, nil, 204)
		if i != maxIngestsPerRoom {
			readArrangement(t, view, interrupted)
		}
	}
}
