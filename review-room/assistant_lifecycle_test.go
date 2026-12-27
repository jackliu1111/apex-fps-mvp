package main

import (
	"bufio"
	"bytes"
	"fmt"
	"net"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestAssistantTrioRetainsPlaybackAndDiscoveryGroups(t *testing.T) {
	f := setup(t, "")
	f.clock.Store(time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC).UnixNano())
	host := f.create(t, "")
	page := f.connect(t, host)
	friends := []admission{f.join(t, host, "B"), f.join(t, host, "C")}
	peers := []*websocket.Conn{f.connect(t, friends[0]), f.connect(t, friends[1])}
	readState(t, page, host.Member, 3, 3)
	a := registerAssistedClip(t, f, host, "A.mp4", false)
	b := registerAssistedClip(t, f, host, "B.mp4", true)
	f.clock.Add(int64(2 * time.Minute))
	c := registerAssistedClip(t, f, host, "C.mp4", true)
	ids := []string{a.ID, b.ID, c.ID}
	sendClipCommand(t, page, map[string]any{"type": "set_discovery_grouping", "groupByDiscovery": true})
	sendClipCommand(t, page, map[string]any{"type": "upload_sources", "clipIds": ids})
	state := readArrangement(t, page, func(s snapshot) bool { return s.UploadFocus == a.ID && len(s.DiscoveryGroups) == 2 })
	sendArrangementEdit(t, page, state.ArrangementVersion, "next", map[string]any{"clipId": b.ID})
	clipRequest(t, f, "PUT", a.base+"/chunks/0", host.Token, a.media, 204)
	downloadToBoth := func(clip assistedClip) snapshot {
		t.Helper()
		for i, friend := range friends {
			if data := clipRequest(t, f, "GET", clip.base+"/chunks/0", friend.Token, nil, 200); !bytes.Equal(data, clip.media) {
				t.Fatalf("member %d received the wrong bytes", i)
			}
			sendClipCommand(t, peers[i], map[string]any{"type": "media_progress", "clipId": clip.ID, "progress": 1})
		}
		return readArrangement(t, peers[0], func(s snapshot) bool {
			for _, item := range s.Clips {
				if item.ID == clip.ID {
					return item.Progress[friends[0].Member] == 1 && item.Progress[friends[1].Member] == 1
				}
			}
			return false
		})
	}
	downloadToBoth(a)
	sendClipCommand(t, page, map[string]any{"type": "media_progress", "clipId": a.ID, "progress": 1})
	sendClipCommand(t, page, map[string]any{"type": "play", "clipId": a.ID})
	before := readArrangement(t, page, func(s snapshot) bool { return s.Playback.State == playbackPlaying })
	if before.ActiveClip != a.ID || before.NextClip != b.ID || before.DiscoveryGroups[0].DiscoveredAt <= 0 {
		t.Fatal("missing initial playback, next clip or discovery time")
	}
	tb, tc := b.issue(t, f, host, "send-b", 200), c.issue(t, f, host, "send-c", 200)
	b.checkHandoff(t, f, tb, "/claim", b.claimBody(false), "active", true, false)
	c.checkHandoff(t, f, tc, "/claim", c.claimBody(false), "active", false, false)
	clipRequest(t, f, "PUT", c.base+"/handoff/chunks/0", tc.Ticket, c.media, 409)
	b.checkHandoff(t, f, tb, "/pause", []byte(`{"paused":true}`), "paused", false, false)
	c.checkHandoff(t, f, tc, "", nil, "active", true, false)
	b.checkHandoff(t, f, tb, "/pause", []byte(`{"paused":false}`), "active", true, false)
	c.checkHandoff(t, f, tc, "", nil, "active", false, false)
	page.CloseNow()
	readArrangement(t, peers[0], func(s snapshot) bool {
		return len(s.Members) == 2 && len(s.Clips) == 3 && s.Clips[1].AssistantUploading && s.Clips[2].AssistantUploading
	})
	page = f.connect(t, host, ids...)
	readState(t, page, host.Member, 3, 3)
	sendClipCommand(t, page, map[string]any{"type": "upload_sources", "clipIds": []string{}})
	sendClipCommand(t, page, map[string]any{"type": "upload_sources", "clipIds": ids})
	sendClipCommand(t, page, map[string]any{"type": "ping"})
	readPlayback(t, page, func(p playbackMessage) bool { return p.Type == "pong" })
	clipRequest(t, f, "PUT", b.base+"/chunks/0", host.Token, b.media, 403)
	b.checkHandoff(t, f, tb, "", nil, "active", true, false)
	page.CloseNow()
	readState(t, peers[0], host.Member, 2, 2)
	f.clock.Add(int64(reconnectGrace + time.Second))
	clipRequest(t, f, "PUT", b.base+"/chunks/0", host.Token, b.media, 401)
	readState(t, peers[0], friends[0].Member, 2, 2)
	clipRequest(t, f, "PUT", b.base+"/handoff/chunks/0", tb.Ticket, b.media, 204)
	b.checkHandoff(t, f, tb, "/claim", b.claimBody(false), "complete", false, true)
	c.checkHandoff(t, f, tc, "", nil, "active", true, false)
	downloadToBoth(b)
	clipRequest(t, f, "PUT", c.base+"/handoff/chunks/0", tc.Ticket, c.media, 204)
	first := downloadToBoth(c)
	second := readArrangement(t, peers[1], func(s snapshot) bool {
		return len(s.Clips) == 3 && s.Clips[2].Ready[0] && s.UploadFocus == "" && s.DownloadFocus == ""
	})
	for _, after := range []snapshot{first, second} {
		if after.Playback != before.Playback || after.NextClip != before.NextClip || after.ArrangementVersion != before.ArrangementVersion ||
			!reflect.DeepEqual(after.DiscoveryGroups, before.DiscoveryGroups) || len(after.Members) != 2 {
			t.Fatal("assistant replaced playback, arrangement, groups or a viewing seat")
		}
		for i, item := range after.Clips {
			if item.ID != ids[i] || item.Uploader != host.Member || item.UploadedAt != before.Clips[i].UploadedAt ||
				item.AssistantUploading || !reflect.DeepEqual(item.AutoCut, before.Clips[i].AutoCut) {
				t.Fatalf("clip %d changed identity, source range or order", i)
			}
		}
	}
	f.clock.Add(int64(defaultAutoPurgeDelay))
	readArrangement(t, peers[0], func(s snapshot) bool { return len(s.Clips) == 3 && s.Clips[1].CloudPurged && s.Clips[2].CloudPurged })
	b.checkHandoff(t, f, tb, "", nil, "complete", false, true)
	c.checkHandoff(t, f, tc, "", nil, "complete", false, true)
	clipRequest(t, f, "PUT", b.base+"/handoff/chunks/0", tb.Ticket, b.media, 204)
	clipRequest(t, f, "GET", b.base+"/chunks/0", friends[0].Token, nil, 404)
	clipRequest(t, f, "POST", b.base+"/restore", friends[0].Token, []byte(`{"fingerprint":"`+b.fingerprint+`"}`), 200)
	clipRequest(t, f, "PUT", b.base+"/handoff/chunks/0", tb.Ticket, b.media, 401)
}

func stalledPut(t *testing.T, f *fixture, path, token string, media []byte) func() {
	t.Helper()
	addr := strings.TrimPrefix(f.url, "http://")
	conn, err := net.DialTimeout("tcp", addr, clipTestTimeout)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	if _, err = fmt.Fprintf(conn, "PUT %s HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nContent-Length: %d\r\nExpect: 100-continue\r\n\r\n", path, addr, token, len(media)); err != nil {
		t.Fatal(err)
	}
	reader := bufio.NewReader(conn)
	expect := func(want int) {
		t.Helper()
		conn.SetReadDeadline(time.Now().Add(clipTestTimeout))
		resp, err := http.ReadResponse(reader, nil)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatalf("expected %d, received %d", want, resp.StatusCode)
		}
	}
	expect(http.StatusContinue)
	if _, err = conn.Write(media[:1]); err != nil {
		t.Fatal(err)
	}
	return func() { t.Helper(); expect(http.StatusConflict) }
}

func TestAssistantStopsPreviousWriterAndReleasesPausedLane(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	page := f.connect(t, host)
	readState(t, page, host.Member, 1, 1)
	c := registerAssistedClip(t, f, host, "B.mp4", false)
	sendClipCommand(t, page, map[string]any{"type": "upload_sources", "clipIds": []string{c.ID}})
	readArrangement(t, page, func(s snapshot) bool { return s.UploadFocus == c.ID })
	verifyStopped := stalledPut(t, f, c.base+"/chunks/0", host.Token, c.media)
	grant := c.issue(t, f, host, "take", 200)
	c.checkHandoff(t, f, grant, "/claim", c.claimBody(false), "active", true, false)
	verifyStopped()
	path := c.base + "/handoff/chunks/0"
	verifyStopped = stalledPut(t, f, path, grant.Ticket, c.media)
	clipRequest(t, f, "PUT", path, grant.Ticket, c.media, 409)
	c.checkHandoff(t, f, grant, "/pause", []byte(`{"paused":true}`), "paused", false, false)
	verifyStopped()
	c.checkHandoff(t, f, grant, "/pause", []byte(`{"paused":false}`), "active", true, false)
	verifyStopped = stalledPut(t, f, path, grant.Ticket, c.media)
	clipRequest(t, f, "DELETE", c.base+"/handoff", grant.Ticket, nil, 204)
	verifyStopped()
	sendClipCommand(t, page, map[string]any{"type": "upload_sources", "clipIds": []string{c.ID}})
	sendClipCommand(t, page, map[string]any{"type": "ping"})
	readPlayback(t, page, func(p playbackMessage) bool { return p.Type == "pong" })
	clipRequest(t, f, "PUT", c.base+"/chunks/0", host.Token, c.media, 403)
	clipRequest(t, f, "POST", c.base+"/restore", host.Token, []byte(`{"fingerprint":"`+c.fingerprint+`"}`), 200)
	clipRequest(t, f, "PUT", c.base+"/chunks/0", host.Token, c.media, 204)
}
