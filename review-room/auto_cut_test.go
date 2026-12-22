package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestAutoCutGroups(t *testing.T) {
	r := &room{}
	add := func(owner string, offset int64) *clip {
		c := &clip{publicClip: publicClip{ID: randomID(12), Uploader: owner, UploaderName: owner,
			clipMetadata:  clipMetadata{Duration: 10},
			RecordingTime: &recordingTime{At: 1797768000000 + offset, Source: "filename_start"}}}
		r.clips = append(r.clips, c)
		r.groupCut(c, &cutRange{Start: 495000, End: 505000, Offset: 480})
		return c
	}
	first := add("Jack", 0)
	if first.GroupID == "" || first.DisplayName != "Jack · 08:15–08:25" {
		t.Fatal(first.publicClip)
	}
	r.groups[0].Name = "用户改名"
	if add("B", 4000).GroupID != first.GroupID || r.groups[0].Name != "用户改名" {
		t.Fatal("late view lost manual name")
	}
	if add("C", 5000).GroupID == first.GroupID {
		t.Fatal("chained overlap grouped")
	}
	if add("D", 2000).GroupID != "" {
		t.Fatal("ambiguous match")
	}
	if add("Jack", 0).GroupID == first.GroupID {
		t.Fatal("duplicate player")
	}
	unknown := &clip{publicClip: publicClip{clipMetadata: clipMetadata{Duration: 10}}}
	r.groupCut(unknown, &cutRange{End: 10000})
	if unknown.GroupID != "" || unknown.AutoCut == nil {
		t.Fatal("unknown source clock")
	}
}

func TestAutoCutRegistrationRetry(t *testing.T) {
	f := setup(t, "")
	host := f.create(t, "")
	ws := f.connect(t, host)
	readState(t, ws, host.Member, 1, 1)
	fields := []byte(`{"operationId":"one","fingerprint":"` + strings.Repeat("a", 64) + `","name":"sample.mp4","width":1920,"height":1080,"duration":10,"size":60,"autoCut":{"startMs":0,"endMs":10000},"recordingTime":{"at":1734000000000,"source":"filename_start"}}`)
	var first string
	for _, status := range []int{201, 200} {
		data := clipRequest(t, f, "POST", "/api/rooms/"+host.Room+"/clips", host.Token, fields, status)
		var c publicClip
		if err := json.Unmarshal(data, &c); err != nil || c.GroupID == "" || (first != "" && first != c.ID) {
			t.Fatal(string(data))
		}
		first = c.ID
	}
}

func TestAutoCutGroupingIgnoresKeyframePadding(t *testing.T) {
	const start = 1797768000000
	r := &room{}
	add := func(owner string, raw string) *clip {
		var cut cutRange
		if err := json.Unmarshal([]byte(raw), &cut); err != nil {
			t.Fatal(err)
		}
		r.cutTasks = append(r.cutTasks, cutTask{ID: cut.TaskID, Member: owner, Match: 1, CompletedAt: start + 60000, Duration: 60000})
		c := &clip{publicClip: publicClip{ID: randomID(12), Uploader: owner, UploaderName: owner,
			clipMetadata: clipMetadata{Duration: float64(cut.End-cut.Start) / 1000}}}
		r.clips = append(r.clips, c)
		r.groupCut(c, &cut)
		return c
	}
	a := add("A", `{"taskId":"a","startMs":10250,"endMs":20000,"requestedStartMs":11000,"requestedEndMs":16000}`)
	b := add("B", `{"taskId":"b","startMs":10000,"endMs":20000,"requestedStartMs":16000,"requestedEndMs":20000}`)
	if a.GroupID == "" || b.GroupID == "" || a.GroupID == b.GroupID {
		t.Fatal("adjacent fights merged through extra context")
	}
	c := add("C", `{"taskId":"c","startMs":11000,"endMs":16000}`)
	if c.GroupID != a.GroupID || a.RecordingTime.At+750 != c.RecordingTime.At {
		t.Fatal("legacy clip and padded view should agree at fight start")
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
