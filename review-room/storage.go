package main

import (
	"errors"
	"fmt"
	"log"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"time"
)

const (
	defaultStorageLimit   = 30_000_000_000
	evictHighWatermarkPct = 90
	evictLowWatermarkPct  = 85
	defaultAutoPurgeDelay = 5 * time.Second
	emptyReservationGrace = 60 * time.Second
)

func storageLimitFromEnv(key string, fallback int64) (int64, error) {
	value := os.Getenv(key)
	if value == "" {
		return fallback, nil
	}
	limit, err := strconv.ParseInt(value, 10, 64)
	if err != nil || limit <= 0 {
		return 0, fmt.Errorf("%s must be a positive integer", key)
	}
	return limit, nil
}

type storageLimits struct {
	global, room, source int64
}

// Unified 30 GB pool by default (ADR 0015): single room and single source
// share the global budget unless explicit env overrides are configured.
func newStorageLimits(global int64) (storageLimits, error) {
	if global == 0 {
		global = defaultStorageLimit
	}
	room, err := storageLimitFromEnv("REVIEW_ROOM_PER_ROOM_LIMIT_BYTES", global)
	if err != nil {
		return storageLimits{}, err
	}
	source, err := storageLimitFromEnv("REVIEW_ROOM_PER_SOURCE_LIMIT_BYTES", global)
	return storageLimits{global: global, room: room, source: source}, err
}

// Each allocated server backing file has its own generation and lifecycle so
// purging and later restoring a clip never double-counts or leaks quota.
type clipFile struct {
	seq                uint64
	gen                uint64
	path               string
	size               int64
	source             netip.Addr
	room               *room
	createdAt          time.Time
	openFiles          int
	unlinked           bool
	deleting, released bool
	owner              *clip
}

func (s *server) effectiveAutoPurgeDelay() time.Duration {
	if s.autoPurgeDelay > 0 {
		return s.autoPurgeDelay
	}
	return defaultAutoPurgeDelay
}

func (s *server) storageRefusalLocked(r *room, source netip.Addr, size int64, checkClipCount bool) string {
	switch {
	case checkClipCount && len(r.clips) >= maxRoomClips:
		return "本房间存储或片段数量已达上限，请删除已看完的片段再上传"
	case size > s.limits.global-s.storageBytes:
		return "服务器临时存储已满，请删除已看完的片段再上传"
	case size > s.limits.room-r.storageBytes:
		return "本房间存储或片段数量已达上限，请删除已看完的片段再上传"
	case size > s.limits.source-s.sourceBytes[source]:
		return "当前网络地址的跨房间存储已达上限，请删除已看完的片段再上传"
	}
	return ""
}

func (s *server) reserveFileStorageLocked(cf *clipFile) {
	if cf == nil {
		return
	}
	if s.sourceBytes == nil {
		s.sourceBytes = make(map[netip.Addr]int64)
	}
	s.storageBytes += cf.size
	cf.room.storageBytes += cf.size
	s.sourceBytes[cf.source] += cf.size
}

func (s *server) releaseFileStorageLocked(cf *clipFile) {
	if cf == nil || !cf.unlinked || cf.released || cf.openFiles > 0 {
		return
	}
	cf.released = true
	s.storageBytes -= cf.size
	cf.room.storageBytes -= cf.size
	s.sourceBytes[cf.source] -= cf.size
	if s.sourceBytes[cf.source] <= 0 {
		delete(s.sourceBytes, cf.source)
	}
}

func (s *server) closeBackingFileLocked(cf *clipFile) {
	if cf == nil {
		return
	}
	cf.openFiles--
	if c := cf.owner; c != nil && c.file == cf && !cf.unlinked && cf.openFiles == 0 {
		s.refreshAutoPurgeLocked(cf.room, c, s.now())
	}
	s.releaseFileStorageLocked(cf)
}

func (s *server) markFileUnlinkedLocked(cf *clipFile) {
	if cf == nil || cf.unlinked {
		return
	}
	cf.unlinked = true
	s.releaseFileStorageLocked(cf)
}

type retiredStorage struct {
	dir   string
	files []*clipFile
	peers []*peer
}

// Filesystem work runs without the room mutex. Reservations remain live until
// unlink succeeds, and while any already-open chunk descriptor is held.
func (s *server) cleanupStorage() {
	s.cleanupMu.Lock()
	defer s.cleanupMu.Unlock()
	s.mu.Lock()
	pending := s.retiredStorage
	s.retiredStorage = nil
	s.mu.Unlock()

	for _, retired := range pending {
		err := os.RemoveAll(retired.dir)
		for _, p := range retired.peers {
			p.end(roomExpired)
		}
		s.mu.Lock()
		if err != nil {
			log.Printf("remove room dir %s: %v", retired.dir, err)
			retired.peers = nil
			s.retiredStorage = append(s.retiredStorage, retired)
		} else {
			for _, cf := range retired.files {
				s.markFileUnlinkedLocked(cf)
			}
		}
		s.mu.Unlock()
	}
}

func (c *clip) staleEmptyReservation(now time.Time) bool {
	return c.file != nil && !c.file.createdAt.IsZero() && c.file.openFiles == 0 &&
		!slices.Contains(c.Ready, true) && !now.Before(c.file.createdAt.Add(emptyReservationGrace))
}

func (r *room) isActivelyWatched(c *clip, now time.Time) bool {
	if r.activeClip != c.ID {
		return false
	}
	// The first registration is selected automatically. An expired
	// assistant or any zero-chunk reservation past start grace has no
	// playable bytes to protect.
	if c.staleEmptyReservation(now) || (c.ingestClaim != "" && r.interrupted(c) && !slices.Contains(c.Ready, true)) {
		return false
	}
	for _, m := range r.members {
		if m.peer != nil && c.Progress[m.ID] < 1 {
			return true
		}
	}
	return false
}

func (r *room) canPurgeRelay(c *clip, now time.Time) bool {
	if c.removing || c.CloudPurged || c.file == nil || c.file.unlinked || c.file.deleting || c.file.openFiles > 0 {
		return false
	}
	if c.assisted() && !c.staleEmptyReservation(now) {
		return false
	}
	if c.HasSource && !c.fullyUploaded() {
		for _, ing := range r.ingests {
			if ing.assistantIngest() && c.isSourceOwner(ing) {
				return false
			}
		}
	}
	return true
}

func (r *room) allMembersReady(c *clip, now time.Time) bool {
	if len(r.members) < 2 || c.assisted() || !r.canPurgeRelay(c, now) {
		return false
	}
	for _, m := range r.members {
		if c.Progress[m.ID] < 1 {
			return false
		}
	}
	return true
}

func (s *server) refreshAutoPurgeLocked(r *room, c *clip, now time.Time) {
	if r.allMembersReady(c, now) {
		if c.purgeAt.IsZero() {
			c.purgeAt = now.Add(s.effectiveAutoPurgeDelay())
		}
	} else {
		c.purgeAt = time.Time{}
	}
}

func (s *server) evictNeededLocked(r *room, source netip.Addr, incoming int64) bool {
	if s.storageBytes+incoming > s.limits.global {
		return true
	}
	high := s.limits.global * evictHighWatermarkPct / 100
	if high > 0 && s.storageBytes+incoming > high {
		return true
	}
	if r != nil && r.storageBytes+incoming > s.limits.room {
		return true
	}
	if s.sourceBytes[source]+incoming > s.limits.source {
		return true
	}
	return false
}

func (s *server) evictSatisfiedLocked(r *room, source netip.Addr, incoming int64) bool {
	if s.storageBytes+incoming > s.limits.global {
		return false
	}
	low := s.limits.global * evictLowWatermarkPct / 100
	if low > 0 && s.storageBytes+incoming > low {
		// Only keep evicting toward low watermark while idle candidates exist.
		return false
	}
	if r != nil && r.storageBytes+incoming > s.limits.room {
		return false
	}
	if s.sourceBytes[source]+incoming > s.limits.source {
		return false
	}
	return true
}

// Pick the oldest idle server backing file across all rooms (or restricted to
// a room/source when only a sub-quota needs relief). Preserves playlist entries.
func (s *server) nextEvictVictimLocked(excludeClip *clip, preferRoom *room, preferSource netip.Addr, needGlobal, needRoom, needSource bool, now time.Time) *clip {
	var victim *clip
	for _, rm := range s.rooms {
		if !needGlobal && needRoom && rm != preferRoom {
			continue
		}
		for _, c := range rm.clips {
			if c == excludeClip || !rm.canPurgeRelay(c, now) {
				continue
			}
			if !needGlobal && !needRoom && needSource && c.file.source != preferSource {
				continue
			}
			if rm.isActivelyWatched(c, now) {
				continue
			}
			if victim == nil || c.file.seq < victim.file.seq {
				victim = c
			}
		}
	}
	return victim
}

// Purge only the server backing file for c, preserving the playlist entry and
// all clients' local OPFS caches. Caller must NOT hold s.mu.
func (s *server) purgeClipFile(c *clip, cf *clipFile, reason string) bool {
	err := os.Remove(cf.path)
	s.mu.Lock()
	defer s.mu.Unlock()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		cf.deleting = false
		log.Printf("purge clip file %s: %v", cf.path, err)
		return false
	}
	s.markFileUnlinkedLocked(cf)
	if c.file == cf {
		c.file = nil
		c.path = ""
		c.committed = c.committed || c.fullyUploaded()
		if c.handoff != nil && c.handoff.state != uploadComplete {
			c.revokeHandoff()
		}
		retryableEmptyReservation := c.awaitingManualSource && !c.Recoverable
		if retryableEmptyReservation {
			c.CloudGen++
		} else {
			c.CloudPurged = true
			c.PurgeReason = reason
		}
		c.HasSource = false
		c.activeRestorer = ""
		c.announceUntil = time.Time{}
		c.purgeAt = time.Time{}
		clear(c.Ready)
		clear(c.RelayNeeded)
		if s.rooms[c.room.id] == c.room {
			s.publishLocked(c.room, false)
		}
	}
	return true
}

// Ensure enough server capacity for incoming bytes by sweeping expired rooms
// and FIFO-evicting oldest idle backing files (90% -> 85%).
// Must be called with s.mu held; returns with s.mu held (re-verifying r/m!).
func (s *server) ensureStorageForLocked(r *room, m *member, excludeClip *clip, source netip.Addr, incoming int64) bool {
	if !s.evictNeededLocked(r, source, incoming) {
		return true
	}
	s.sweepLocked()
	s.mu.Unlock()
	s.cleanupStorage()
	s.mu.Lock()
	if s.rooms[r.id] != r || (m != nil && (r.session(m.token) != m || !m.mediaConnected(s.now()))) {
		return false
	}

	for !s.evictSatisfiedLocked(r, source, incoming) {
		needGlobal := s.storageBytes+incoming > s.limits.global || s.storageBytes+incoming > s.limits.global*evictLowWatermarkPct/100
		needRoom := r.storageBytes+incoming > s.limits.room
		needSource := s.sourceBytes[source]+incoming > s.limits.source
		victim := s.nextEvictVictimLocked(excludeClip, r, source, needGlobal, needRoom, needSource, s.now())
		if victim == nil {
			break
		}
		cf := victim.file
		cf.deleting = true
		s.mu.Unlock()
		ok := s.purgeClipFile(victim, cf, "evicted")
		s.mu.Lock()
		if s.rooms[r.id] != r || (m != nil && (r.session(m.token) != m || !m.mediaConnected(s.now()))) {
			return false
		}
		if !ok {
			break
		}
	}
	return true
}

func (s *server) allocateClipFileLocked(c *clip, source netip.Addr) error {
	if c.file != nil {
		return errors.New("clip already allocated")
	}
	previous := c.CloudGen
	if previous == 0 || c.CloudPurged {
		c.CloudGen++
	}
	name := fmt.Sprintf("%s-%d.part", c.ID, c.CloudGen)
	filePath := filepath.Join(s.root, c.room.id, name)
	if err := createSparseFile(filePath, c.Size); err != nil {
		c.CloudGen = previous
		return err
	}
	s.fileSeq++
	cf := &clipFile{
		owner:     c,
		seq:       s.fileSeq,
		gen:       c.CloudGen,
		path:      filePath,
		size:      c.Size,
		source:    source,
		room:      c.room,
		createdAt: s.now(),
	}
	c.file = cf
	c.path = filePath
	c.source = source
	c.CloudPurged = false
	c.PurgeReason = ""
	c.purgeAt = time.Time{}
	s.reserveFileStorageLocked(cf)
	return nil
}

// Called from sweep() outside s.mu to execute any due 5-second auto-purges.
func (s *server) runDueAutoPurges() {
	s.mu.Lock()
	now := s.now()
	type purgeJob struct {
		clip *clip
		file *clipFile
	}
	var jobs []purgeJob
	for _, r := range s.rooms {
		for _, c := range r.clips {
			if !c.purgeAt.IsZero() && !now.Before(c.purgeAt) && r.allMembersReady(c, now) {
				jobs = append(jobs, purgeJob{clip: c, file: c.file})
				c.file.deleting = true
			}
		}
	}
	s.mu.Unlock()
	for _, job := range jobs {
		s.purgeClipFile(job.clip, job.file, "all_downloaded")
	}
}

// Validate and reserve the entire selection under the room lock. The files
// can then be unlinked without blocking other rooms or switching playback
// through intermediate clips that are also about to disappear.
func (s *server) deleteClips(r *room, m *member, p *peer, cmd roomCommand) {
	s.mu.Lock()
	s.deleteClipsAndUnlock(r, m, p, cmd)
}

func (s *server) deleteClipsAndUnlock(r *room, m *member, p *peer, cmd roomCommand) {
	if s.rooms[r.id] != r || m.peer != p || r.session(m.token) != m {
		s.mu.Unlock()
		return
	}
	reply := func(message string) {
		if p == nil {
			return // HTTP cancellation of a workspace upload without a socket
		}
		if cmd.EditID != 0 {
			p.send(arrangementResult{Type: "arrangement_result", EditID: cmd.EditID, Error: message})
		} else if message != "" {
			p.send(commandError{Type: "error", Error: message})
		}
	}
	ids := cmd.ClipIDs
	if cmd.Type == "delete_clip" {
		ids = []string{cmd.ClipID}
	} else if m.ingest {
		reply("投递会话不支持批量删除")
		s.mu.Unlock()
		return
	} else if cmd.ArrangementVersion != nil && *cmd.ArrangementVersion != r.arrangementVersion {
		reply(staleArrangement)
		s.mu.Unlock()
		return
	}
	selected, ok := r.selectedClips(ids)
	if !ok || len(selected) == 0 {
		reply("复盘片段已删除或选择已失效，请重新选择")
		s.mu.Unlock()
		return
	}
	files := make([]*clipFile, len(selected))
	for i, c := range selected {
		if c.file != nil && c.file.deleting {
			reply("正在清理临时片段文件，请稍后重试")
			s.mu.Unlock()
			return
		}
		if (m.ingest && c.ingestOwner != m.ID) || (!m.ingest && c.Uploader != m.ID && r.host != m.ID) {
			reply("仅上传者或房主可以删除该片段")
			s.mu.Unlock()
			return
		}
		if m.ingest && (c.committed || c.fullyUploaded()) {
			reply("已上传完成的片段不能由工作区取消")
			s.mu.Unlock()
			return
		}
		files[i] = c.file
	}
	for _, c := range selected {
		c.removing = true
	}
	s.publishLocked(nil, false)
	s.mu.Unlock()

	removed := make(map[string]bool, len(selected))
	for i, cf := range files {
		if cf != nil && cf.path != "" {
			if err := os.Remove(cf.path); err != nil && !errors.Is(err, os.ErrNotExist) {
				continue
			}
		}
		removed[ids[i]] = true
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	for i, c := range selected {
		if !removed[c.ID] {
			c.removing = false
			continue
		}
		s.markFileUnlinkedLocked(files[i])
		if c.file == files[i] {
			c.file = nil
		}
	}
	if s.rooms[r.id] != r {
		return
	}
	if len(removed) > 0 {
		r.removeClips(removed, m, s.now())
	}
	s.publishLocked(r, false)
	switch {
	case len(removed) == 0:
		reply("无法删除临时片段文件")
	case len(removed) < len(selected):
		reply(fmt.Sprintf("已删除 %d 段，还有 %d 段无法删除，请重新确认。", len(removed), len(selected)-len(removed)))
	default:
		reply("")
	}
}

func (r *room) removeClips(removed map[string]bool, m *member, now time.Time) {
	// Count surviving predecessors in the latest order, even if a teammate
	// reordered other clips while the files were being removed.
	index := 0
	for _, c := range r.clips {
		if c.ID == r.activeClip {
			break
		}
		if !removed[c.ID] {
			index++
		}
	}
	r.clips = slices.DeleteFunc(r.clips, func(c *clip) bool { return removed[c.ID] })
	r.pruneRecordingGroups()
	r.arrangementVersion++
	r.active = now
	if removed[r.nextClip] {
		r.nextClip = ""
	}
	if removed[r.activeClip] {
		r.clearAllLasers()
		r.activeClip, r.nextClip = r.nextClip, ""
		if r.activeClip == "" && len(r.clips) > 0 {
			r.activeClip = r.clips[min(index, len(r.clips)-1)].ID
		}
		r.syncPlaybackForSelection(now)
		r.noteAction(m, "delete_clip")
	}
}
