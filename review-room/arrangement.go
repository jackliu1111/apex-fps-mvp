package main

import (
	"cmp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

type clipGroup struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	automatic bool
}

func (r *room) groupIndex(id string) int {
	return slices.IndexFunc(r.groups, func(g clipGroup) bool { return g.ID == id })
}

// Keep one flat list of the original clip pointers. Group operations never
// copy a media file or replace its associated transfer and cache state.
func (r *room) orderByGroup() {
	rank := map[string]int{"": len(r.groups)}
	for i, group := range r.groups {
		rank[group.ID] = i
	}
	slices.SortStableFunc(r.clips, func(a, b *clip) int { return cmp.Compare(rank[a.GroupID], rank[b.GroupID]) })
}

func (r *room) selectedClips(ids []string) ([]*clip, bool) {
	if len(ids) > len(r.clips) {
		return nil, false
	}
	result := make([]*clip, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		c := r.clip(id)
		if c == nil || c.removing || seen[id] {
			return nil, false
		}
		seen[id] = true
		result = append(result, c)
	}
	return result, true
}

// Move in the order specified by the editor. A blank anchor appends to the group.
func (r *room) placeClips(selected []*clip, groupID, beforeID string) {
	for _, c := range selected {
		c.GroupID = groupID
	}
	r.clips = slices.DeleteFunc(r.clips, func(c *clip) bool { return slices.Contains(selected, c) })
	pos := len(r.clips)
	if beforeID != "" {
		pos = slices.IndexFunc(r.clips, func(c *clip) bool { return c.ID == beforeID })
	}
	r.clips = slices.Insert(r.clips, pos, selected...)
	r.orderByGroup()
}

const staleArrangement = "复盘清单已变化，请按最新编排重试"

// s.mu serializes each edit with registration, deletion and other edits.
// All IDs and anchors are checked before the first mutation.
func (r *room) editArrangement(cmd roomCommand) string {
	if cmd.ArrangementVersion != nil && *cmd.ArrangementVersion != r.arrangementVersion {
		return staleArrangement
	}
	if cmd.Type == "reorder_clips" {
		// A legacy tab can only replace a flat order in an unedited room.
		// It has no group membership or base revision to preserve.
		ordered, ok := r.selectedClips(cmd.ClipIDs)
		if r.usesArrangement || !ok || len(ordered) != len(r.clips) {
			return staleArrangement
		}
		r.clips = ordered
		return ""
	}
	if cmd.ArrangementVersion == nil {
		return staleArrangement
	}
	name := strings.TrimSpace(cmd.Name)
	switch cmd.Op {
	case "create", "rename", "rename_clip":
		if (cmd.Op != "rename_clip" && name == "") || utf8.RuneCountInString(name) > 60 || strings.IndexFunc(name, unicode.IsControl) >= 0 {
			return "请使用 1 至 60 个字的单行名称"
		}
	}
	index := r.groupIndex(cmd.GroupID)
	selected, ok := r.selectedClips(cmd.ClipIDs)
	if !ok {
		return staleArrangement
	}
	switch cmd.Op {
	case "create":
		if len(r.groups) >= maxRoomClips {
			return "本房间的分组数量已达上限"
		}
		group := clipGroup{ID: randomID(12), Name: name}
		r.groups = append(r.groups, group)
		r.placeClips(selected, group.ID, "")
	case "rename":
		if index < 0 {
			return staleArrangement
		}
		r.groups[index].Name = name
		r.groups[index].automatic = false
	case "rename_clip":
		c := r.clip(cmd.ClipID)
		if c == nil || c.removing {
			return staleArrangement
		}
		c.DisplayName = name
	case "move_group":
		if index < 0 {
			return staleArrangement
		}
		before := len(r.groups)
		if cmd.BeforeID != "" {
			before = r.groupIndex(cmd.BeforeID)
			if before < 0 || index == before {
				return staleArrangement
			}
		}
		group := r.groups[index]
		r.groups = slices.Delete(r.groups, index, index+1)
		if index < before {
			before--
		}
		r.groups = slices.Insert(r.groups, before, group)
		r.orderByGroup()
	case "dissolve", "merge":
		if index < 0 {
			return staleArrangement
		}
		if cmd.Op == "merge" && (cmd.TargetGroupID == cmd.GroupID || r.groupIndex(cmd.TargetGroupID) < 0) {
			return staleArrangement
		}
		for _, src := range r.recordings {
			if src.groupID == cmd.GroupID {
				src.retired = true
				break
			}
		}
		var merging []*clip
		for _, c := range r.clips {
			if c.GroupID != cmd.GroupID {
				continue
			}
			if cmd.Op == "dissolve" {
				c.GroupID = ""
			} else {
				merging = append(merging, c)
			}
		}
		r.groups = slices.Delete(r.groups, index, index+1)
		if cmd.Op == "merge" {
			r.placeClips(merging, cmd.TargetGroupID, "")
		} else {
			r.orderByGroup()
		}
	case "move":
		if len(selected) == 0 || (cmd.GroupID != "" && index < 0) {
			return staleArrangement
		}
		if cmd.BeforeID != "" {
			anchor := r.clip(cmd.BeforeID)
			if anchor == nil || anchor.removing || anchor.GroupID != cmd.GroupID || slices.Contains(selected, anchor) {
				return staleArrangement
			}
		}
		r.placeClips(selected, cmd.GroupID, cmd.BeforeID)
	case "next":
		if cmd.ClipID != "" {
			c := r.clip(cmd.ClipID)
			if c == nil || c.removing || c.ID == r.activeClip {
				return "请指定当前片段以外的下一段"
			}
		}
		r.nextClip = cmd.ClipID
	default:
		return "未知编排操作"
	}
	r.pruneRecordingGroups()
	r.usesArrangement = true
	return ""
}

const discoveryTolerance = 90 * time.Second
const noDiscoveryTime int64 = 0

type discoveryGroup struct {
	DiscoveredAt int64    `json:"discoveredAt"`
	ClipIDs      []string `json:"clipIds"`
}

func (r *room) discoveryGroups() []discoveryGroup {
	if !r.groupByDiscovery {
		return nil
	}
	var times []int64
	for _, c := range r.clips {
		if c.discoveredAt > noDiscoveryTime {
			times = append(times, c.discoveredAt)
		}
	}
	slices.Sort(times)
	var groups []discoveryGroup
	index := make(map[int64]int, len(times))
	for _, at := range times {
		if len(groups) == 0 || at-groups[len(groups)-1].DiscoveredAt > discoveryTolerance.Milliseconds() {
			groups = append(groups, discoveryGroup{DiscoveredAt: at})
		}
		index[at] = len(groups) - 1
	}
	if len(times) < len(r.clips) {
		index[noDiscoveryTime] = len(groups)
		groups = append(groups, discoveryGroup{})
	}
	for _, c := range r.clips {
		group := &groups[index[c.discoveredAt]]
		group.ClipIDs = append(group.ClipIDs, c.ID)
	}
	return groups
}
