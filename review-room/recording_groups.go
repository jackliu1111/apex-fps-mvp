package main

import (
	"path"
	"regexp"
	"slices"
	"strings"
	"unicode"
)

type recordingKey struct {
	author, taskID, batch string
}

// The counter and original group outlive deleted clips. Explicitly dissolving
// or merging a group retires the destination, not the recording's numbering.
type recordingSeries struct {
	groupID string
	last    int
	retired bool
}

var (
	recordingTaskID  = regexp.MustCompile("^[0-9a-f]{32}$")
	recordingBatchID = regexp.MustCompile("^[0-9a-f]{64}$")
)

func recordingStem(name string) string {
	if len(name) > 1024 || strings.ContainsAny(name, "/\\") || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return ""
	}
	ext := path.Ext(name)
	switch strings.ToLower(ext) {
	case ".mp4", ".mkv", ".mov", ".webm":
		return strings.TrimSpace(strings.TrimSuffix(name, ext))
	}
	return ""
}

// Called under s.mu after successful allocation and deduplication. A batch
// groups anonymous transfers only. It never identifies or authorizes a viewer.
func (r *room) groupRecording(c *clip, name, batch string) {
	stem := recordingStem(name)
	if stem == "" || !recordingTaskID.MatchString(c.AutoCut.TaskID) {
		return
	}
	key := recordingKey{author: c.Uploader, taskID: c.AutoCut.TaskID}
	if !c.pinnedAuthor && recordingBatchID.MatchString(batch) {
		key.author, key.batch = "", batch
	}
	src := r.recordings[key]
	if src == nil {
		// Bound historical counters even if the room keeps deleting all media.
		if len(r.recordings) >= 4096 {
			return
		}
		if r.recordings == nil {
			r.recordings = make(map[recordingKey]*recordingSeries)
		}
		src = &recordingSeries{groupID: randomID(12)}
		r.recordings[key] = src
	}
	src.last++
	c.SourceName, c.SourceFileName = stem, name
	c.SourceGroupID, c.SourceNumber = src.groupID, src.last
	c.DisplayName = ""
	if src.retired {
		return
	}
	if r.groupIndex(src.groupID) < 0 {
		if len(r.groups) >= maxRoomClips {
			return
		}
		r.groups = append(r.groups, clipGroup{ID: src.groupID, Name: stem, automatic: true})
	}
	c.GroupID = src.groupID
	r.usesArrangement = true
	r.orderByGroup()
}

func (r *room) pruneRecordingGroups() {
	if len(r.recordings) == 0 {
		return
	}
	occupied := make(map[string]bool, len(r.clips))
	for _, c := range r.clips {
		occupied[c.GroupID] = true
	}
	r.groups = slices.DeleteFunc(r.groups, func(g clipGroup) bool { return g.automatic && !occupied[g.ID] })
}

func (r *room) claimRecordings(ingest, viewer string) {
	// The claim authorizes only this ingest's clips. Use their existing group
	// IDs to migrate the counter without attributing other sessions' clips.
	groups := make(map[string]bool)
	for _, c := range r.clips {
		if c.ingestOwner == ingest && c.SourceGroupID != "" {
			groups[c.SourceGroupID] = true
		}
	}
	for key, src := range r.recordings {
		if key.author != ingest && !(key.batch != "" && groups[src.groupID]) {
			continue
		}
		delete(r.recordings, key)
		key.author, key.batch = viewer, ""
		if prior := r.recordings[key]; prior != nil {
			// A claim must not move or renumber either existing batch.
			prior.last = max(prior.last, src.last)
		} else {
			r.recordings[key] = src
		}
	}
}
