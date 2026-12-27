package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

type assistedClip struct {
	publicClip
	base, fingerprint string
	hashes            []string
	media             []byte
}

func registerAssistedClip(t *testing.T, f *fixture, author admission, name string, direct bool) assistedClip {
	t.Helper()
	path := "../tests/fixtures/recordings-v1/" + name
	if name == "demo-apex-clip.mp4" {
		path = "../site/" + name
	}
	video, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	c := assistedClip{media: video}
	combined := sha256.New()
	for start := 0; start < len(video); start += chunkBytes {
		digest := sha256.Sum256(video[start:min(len(video), start+chunkBytes)])
		c.hashes = append(c.hashes, hex.EncodeToString(digest[:]))
		combined.Write(digest[:])
	}
	c.fingerprint = hex.EncodeToString(combined.Sum(nil))
	body, _ := json.Marshal(map[string]any{
		"name": name, "size": len(video), "width": 320, "height": 180, "duration": 60, "preferDirect": direct,
		"fingerprint": c.fingerprint, "operationId": "register-" + strings.TrimSuffix(name, ".mp4"),
		"autoCut": map[string]any{"taskId": name, "startMs": 3100, "endMs": 63100, "requestedStartMs": 3150, "requestedEndMs": 63000},
		"task":    map[string]any{"id": name, "completedAt": 1734000000000, "durationMs": 70000, "stage": "done", "percent": 100, "discoveryAgeMs": 1000},
	})
	path = "/api/rooms/" + author.Room + "/clips"
	data := clipRequest(t, f, "POST", path, author.Token, body, 201)
	if err := json.Unmarshal(data, &c.publicClip); err != nil || c.AutoCut == nil || c.ID == "" {
		t.Fatal("expected a registered automatic cut", err)
	}
	c.base = path + "/" + c.ID
	return c
}

type ticketResponse struct {
	Ticket    string
	ExpiresAt int64
}

func (c assistedClip) issue(t *testing.T, f *fixture, author admission, operation string, want int) ticketResponse {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"operationId": operation, "fingerprint": c.fingerprint})
	data := clipRequest(t, f, "POST", c.base+"/handoff", author.Token, body, want)
	var grant ticketResponse
	if want == 200 {
		if json.Unmarshal(data, &grant) != nil || len(grant.Ticket) < 32 || grant.Ticket == author.Token || grant.ExpiresAt <= time.Unix(0, f.clock.Load()).UnixMilli() {
			t.Fatal("expected a scoped, expiring upload ticket")
		}
	}
	return grant
}

func (c assistedClip) claimBody(paused bool) []byte {
	body, _ := json.Marshal(map[string]any{"fingerprint": c.fingerprint, "size": c.Size, "paused": paused, "chunkHashes": c.hashes})
	return body
}

func (c assistedClip) checkHandoff(t *testing.T, f *fixture, grant ticketResponse, action string, body []byte, state string, allowed bool, ready ...bool) {
	t.Helper()
	method := http.MethodGet
	if action != "" {
		method = http.MethodPost
	}
	data := clipRequest(t, f, method, c.base+"/handoff"+action, grant.Ticket, body, 200)
	var status struct {
		State     string
		ChunkSize int64
		Ready     []bool
		CanUpload bool
		ExpiresAt int64
	}
	var fields map[string]any
	if json.Unmarshal(data, &fields) != nil || len(fields) != 5 || bytes.Contains(data, []byte(grant.Ticket)) {
		t.Fatal("status exposed data beyond the five task fields")
	}
	if json.Unmarshal(data, &status) != nil || status.State != state || status.CanUpload != allowed || status.ExpiresAt != grant.ExpiresAt || status.ChunkSize != chunkBytes || !slices.Equal(status.Ready, ready) {
		t.Fatalf("handoff status = %+v, want %s, canUpload=%t ready=%v", status, state, allowed, ready)
	}
}

func TestAssistantScopedTicket(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	friend := f.join(t, host, "Friend")
	f.connect(t, friend)
	readState(t, ws, host.Member, 2, 2)
	c := registerAssistedClip(t, f, host, "B.mp4", true)
	other := registerAssistedClip(t, f, host, "C.mp4", true)
	c.issue(t, f, friend, "guest", 403)
	c.issue(t, f, host, "", 400)
	c.issue(t, f, host, "register-B", 409)
	bad := c
	bad.fingerprint = strings.Repeat("0", 64)
	bad.issue(t, f, host, "wrong", 409)
	grant := c.issue(t, f, host, "try", 200)
	if retry := c.issue(t, f, host, "try", 200); retry != grant {
		t.Fatal("lost issuance response minted a second ticket")
	}
	c.checkHandoff(t, f, grant, "", nil, "pending", false, false)
	u := c.base + "/handoff"
	clipRequest(t, f, "PUT", u+"/chunks/0", grant.Ticket, c.media, 409)
	clipRequest(t, f, "GET", other.base+"/handoff", grant.Ticket, nil, 401)
	clipRequest(t, f, "GET", c.base+"/chunks/0", grant.Ticket, nil, 401)
	clipRequest(t, f, "PUT", c.base+"/chunks/0", grant.Ticket, c.media, 401)
	f.post(t, "/api/rooms/"+host.Room+"/leave", grant.Ticket, nil, 401)
	withoutSeat := host
	withoutSeat.Token = grant.Ticket
	closed(t, f.connect(t, withoutSeat), sessionEnded)
	newGrant := c.issue(t, f, host, "replace", 200)
	clipRequest(t, f, "POST", u+"/claim", grant.Ticket, c.claimBody(false), 401)
	clipRequest(t, f, "POST", u+"/claim", newGrant.Ticket, bad.claimBody(false), 422)
	bad = c
	bad.Size++
	clipRequest(t, f, "POST", u+"/claim", newGrant.Ticket, bad.claimBody(false), 422)
	bad = c
	bad.hashes = []string{strings.Repeat("0", 64)}
	clipRequest(t, f, "POST", u+"/claim", newGrant.Ticket, bad.claimBody(false), 422)
	c.checkHandoff(t, f, newGrant, "/claim", c.claimBody(true), "paused", false, false)
	c.checkHandoff(t, f, newGrant, "/claim", c.claimBody(false), "paused", false, false)
	c.issue(t, f, host, "steal", 409)
	clipRequest(t, f, "DELETE", u, friend.Token, nil, 403)
	clipRequest(t, f, "PUT", u+"/chunks/0", newGrant.Ticket, c.media, 409)
	clipRequest(t, f, "PUT", c.base+"/chunks/0", host.Token, c.media, 403)
	c.checkHandoff(t, f, newGrant, "/pause", []byte(`{"paused":false}`), "active", true, false)
	clipRequest(t, f, "PUT", u+"/chunks/0", newGrant.Ticket, c.media[:len(c.media)-1], 400)
	altered := bytes.Clone(c.media)
	altered[len(altered)-1] ^= 1
	clipRequest(t, f, "PUT", u+"/chunks/0", newGrant.Ticket, altered, 422)
	c.checkHandoff(t, f, newGrant, "", nil, "active", true, false)
	clipRequest(t, f, "GET", c.base+"/chunks/0", friend.Token, nil, 404)
	clipRequest(t, f, "PUT", u+"/chunks/0", newGrant.Ticket, c.media, 204)
	c.checkHandoff(t, f, newGrant, "", nil, "complete", false, true)
	clipRequest(t, f, "PUT", u+"/chunks/0", newGrant.Ticket, altered, 204)
	if got := clipRequest(t, f, "GET", c.base+"/chunks/0", friend.Token, nil, 200); !bytes.Equal(got, c.media) {
		t.Fatal("duplicate PUT overwrote a committed chunk")
	}
	c.issue(t, f, host, "after", 409)
}

func TestAssistantTakesOverExistingChunksAfterHostLeaves(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	friend := f.join(t, host, "Friend")
	receiver := f.connect(t, friend)
	readState(t, ws, host.Member, 2, 2)
	c := registerAssistedClip(t, f, host, "demo-apex-clip.mp4", false)
	sendClipCommand(t, ws, map[string]any{"type": "upload_sources", "clipIds": []string{c.ID}})
	readArrangement(t, ws, func(s snapshot) bool { return s.UploadFocus == c.ID })
	grant := c.issue(t, f, host, "parts", 200)
	clipRequest(t, f, "PUT", c.base+"/chunks/0", host.Token, c.media[:chunkBytes], 204)
	c.checkHandoff(t, f, grant, "", nil, "pending", false, true, false)
	c.checkHandoff(t, f, grant, "/claim", c.claimBody(false), "active", true, true, false)
	sendClipCommand(t, ws, map[string]any{"type": "upload_sources", "clipIds": []string{}})
	f.post(t, "/api/rooms/"+host.Room+"/leave", host.Token, nil, 204)
	after := readState(t, receiver, friend.Member, 1, 1)
	if len(after.Clips) != 1 || after.Clips[0].Uploader != host.Member || after.Clips[0].Sender == host.Member || !after.Clips[0].HasSource || after.Clips[0].Interrupted || after.Clips[0].PreferDirect {
		t.Fatal("host departure changed the clip or revoked its delegated source")
	}
	encoded, _ := json.Marshal(after)
	if !bytes.Contains(encoded, []byte(`"assistantUpload":true`)) || !bytes.Contains(encoded, []byte(`"assistantUploading":true`)) || bytes.Contains(encoded, []byte(grant.Ticket)) || bytes.Contains(encoded, []byte(host.Token)) {
		t.Fatal("missing capability or credentials leaked in room snapshot")
	}
	f.clock.Add(int64(reconnectGrace))
	c.checkHandoff(t, f, grant, "/claim", c.claimBody(false), "active", true, true, false)
	clipRequest(t, f, "PUT", c.base+"/handoff/chunks/1", grant.Ticket, c.media[chunkBytes:], 204)
	c.checkHandoff(t, f, grant, "", nil, "complete", false, true, true)
	for index, part := range [][]byte{c.media[:chunkBytes], c.media[chunkBytes:]} {
		if got := clipRequest(t, f, "GET", fmt.Sprintf("%s/chunks/%d", c.base, index), friend.Token, nil, 200); !bytes.Equal(got, part) {
			t.Fatalf("relayed chunk %d did not match source", index)
		}
	}
}

func TestAssistantCancellationAndExpiryAllowRestore(t *testing.T) {
	for _, action := range []string{"author", "ticket", "timeout"} {
		t.Run(action, func(t *testing.T) {
			f := setup(t, "")
			host := f.create(t, "")
			ws := f.connect(t, host)
			friend := f.join(t, host, "Friend")
			receiver := f.connect(t, friend)
			readState(t, ws, host.Member, 2, 2)
			c := registerAssistedClip(t, f, host, "A.mp4", true)
			grant := c.issue(t, f, host, "grant", 200)
			c.checkHandoff(t, f, grant, "/claim", c.claimBody(true), "paused", false, false)
			u := c.base + "/handoff"
			restore := []byte(`{"fingerprint":"` + c.fingerprint + `"}`)
			clipRequest(t, f, "POST", c.base+"/restore", friend.Token, restore, 409)
			switch action {
			case "author":
				clipRequest(t, f, "DELETE", u, host.Token, nil, 204)
				clipRequest(t, f, "DELETE", u, host.Token, nil, 204)
			case "ticket":
				clipRequest(t, f, "DELETE", u, grant.Ticket, nil, 204)
			case "timeout":
				f.clock.Add(int64(time.Hour))
				sendClipCommand(t, receiver, map[string]any{"type": "seek", "clipId": c.ID, "mediaTime": 2.5})
				readArrangement(t, receiver, func(s snapshot) bool { return s.Playback.Action == "seek" })
				f.clock.Add(int64(5 * time.Hour))
			}
			clipRequest(t, f, "GET", u, grant.Ticket, nil, 401)
			clipRequest(t, f, "PUT", u+"/chunks/0", grant.Ticket, c.media, 401)
			state := readArrangement(t, receiver, func(s snapshot) bool { return len(s.Clips) == 1 && s.Clips[0].Interrupted && s.Clips[0].Recoverable })
			if state.Clips[0].ID != c.ID || state.Clips[0].Uploader != host.Member {
				t.Fatal("cancellation replaced the original clip")
			}
			clipRequest(t, f, "POST", c.base+"/restore", friend.Token, restore, 200)
			clipRequest(t, f, "PUT", c.base+"/chunks/0", friend.Token, c.media, 204)
		})
	}
}

func TestAssistantNoViewerRetention(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	c := registerAssistedClip(t, f, host, "A.mp4", false)
	pending := c.issue(t, f, host, "pending", 200)
	f.clock.Add(int64(5 * time.Minute))
	clipRequest(t, f, "POST", c.base+"/handoff/claim", pending.Ticket, c.claimBody(false), 401)
	grant := c.issue(t, f, host, "active", 200)
	c.checkHandoff(t, f, grant, "/claim", c.claimBody(false), "active", true, false)
	f.post(t, "/api/rooms/"+host.Room+"/leave", host.Token, nil, 204)
	f.clock.Add(int64(31 * time.Minute))
	c.checkHandoff(t, f, grant, "", nil, "active", true, false)
	clipRequest(t, f, "PUT", c.base+"/handoff/chunks/0", grant.Ticket, c.media, 204)
	c.checkHandoff(t, f, grant, "", nil, "complete", false, true)
	f.clock.Add(int64(5 * time.Minute))
	clipRequest(t, f, "GET", c.base+"/handoff", grant.Ticket, nil, 404)
}
