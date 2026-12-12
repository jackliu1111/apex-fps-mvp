package main

import (
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	chunkBytes     = 4 * 1024 * 1024
	maxClipBytes   = 2_000_000_000
	copyBufferSize = 32 * 1024
)

type clipMetadata struct {
	PreferDirect bool    `json:"preferDirect"`
	Name         string  `json:"name"`
	Size         int64   `json:"size"`
	Duration     float64 `json:"duration"`
	Width        int     `json:"width"`
	Height       int     `json:"height"`
	FrameRate    float64 `json:"frameRate,omitempty"`
}

type publicClip struct {
	clipMetadata
	ID          string             `json:"id"`
	Uploader    string             `json:"uploader"`
	ChunkSize   int64              `json:"chunkSize"`
	Ready       []bool             `json:"ready"`
	Progress    map[string]float64 `json:"progress"`
	Interrupted bool               `json:"interrupted"`
	HasSource   bool               `json:"hasSource"`
	RelayNeeded []bool             `json:"relayNeeded"`
	Routes      map[string]string  `json:"routes"`
}

type clip struct {
	publicClip
	fingerprint string
	openFiles   int
	unlinked    bool
	removing    bool
	path        string
	deferred    map[string]bool
	requests    map[string][]bool
	writing     []bool // Each chunk can have only one writer. Completed chunks are immutable.
}

func (r *room) clip(id string) *clip {
	for _, clip := range r.clips {
		if clip.ID == id {
			return clip
		}
	}
	return nil
}

func (r *room) snapshotClips() []publicClip {
	clips := make([]publicClip, 0, len(r.clips))
	for _, clip := range r.clips {
		view := clip.publicClip
		view.Interrupted = r.interrupted(clip)
		view.Ready = slices.Clone(clip.Ready)
		view.RelayNeeded = slices.Clone(clip.RelayNeeded)
		view.Routes = make(map[string]string)
		view.Progress = make(map[string]float64)
		for _, member := range r.members {
			if member.peer != nil {
				view.Progress[member.ID] = clip.Progress[member.ID]
				if route := clip.Routes[member.ID]; route != "" {
					view.Routes[member.ID] = route
				}
			}
		}
		clips = append(clips, view)
	}
	return clips
}

// lockMediaSession returns with s.mu held on successful authentication.
func (s *server) lockMediaSession(w http.ResponseWriter, req *http.Request) (*room, *member) {
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		reject(w, http.StatusNotFound, "房间已销毁或不存在")
		return nil, nil
	}
	token, bearer := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	m := r.session(token)
	if !bearer || m == nil {
		s.mu.Unlock()
		reject(w, http.StatusUnauthorized, "会话已失效")
		return nil, nil
	}
	if m.peer == nil {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "请等待房间重新连接")
		return nil, nil
	}
	return r, m
}

func (s *server) registerClip(w http.ResponseWriter, req *http.Request) {
	var input struct {
		clipMetadata
		Fingerprint string
	}
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&input) != nil ||
		(input.Fingerprint != "" && !validFingerprint(input.Fingerprint)) {
		reject(w, http.StatusBadRequest, "复盘片段信息格式错误")
		return
	}
	metadata := input.clipMetadata
	extension := strings.ToLower(filepath.Ext(metadata.Name))
	if !slices.Contains([]string{".mp4", ".webm", ".mkv"}, extension) ||
		len(metadata.Name) > 1024 || metadata.Size <= 0 ||
		metadata.Duration <= 0 || metadata.Width <= 0 || metadata.Height <= 0 ||
		(metadata.FrameRate != 0 && (metadata.FrameRate < 1 || metadata.FrameRate > 1000)) {
		reject(w, http.StatusBadRequest, "无效的复盘片段信息")
		return
	}
	if metadata.Size > maxClipBytes {
		reject(w, http.StatusRequestEntityTooLarge, "单个复盘片段不能超过 2 GB")
		return
	}
	r, m := s.lockMediaSession(w, req)
	if r == nil {
		return
	}
	if !s.hasClipStorageLocked(metadata.Size) {
		s.sweepLocked()
		s.mu.Unlock()
		s.cleanupStorage()
		r, m = s.lockMediaSession(w, req)
		if r == nil {
			return
		}
		if !s.hasClipStorageLocked(metadata.Size) {
			s.mu.Unlock()
			reject(w, http.StatusInsufficientStorage, "服务器临时存储已满，请删除已看完的片段再上传")
			return
		}
	}
	id := randomID(12)
	path := filepath.Join(s.root, r.id, id+".part")
	if err := createSparseFile(path, metadata.Size); err != nil {
		s.mu.Unlock()
		reject(w, http.StatusInternalServerError, "无法创建临时片段文件")
		return
	}
	s.storageBytes += metadata.Size
	count := (metadata.Size + chunkBytes - 1) / chunkBytes
	view := publicClip{
		clipMetadata: metadata, ID: id, Uploader: m.ID, ChunkSize: chunkBytes,
		Ready: make([]bool, count), Progress: map[string]float64{}, HasSource: input.Fingerprint == "",
		RelayNeeded: make([]bool, count), Routes: map[string]string{},
	}
	r.clips = append(r.clips, &clip{
		publicClip: view, path: path, writing: make([]bool, count), deferred: make(map[string]bool),
		fingerprint: input.Fingerprint, requests: make(map[string][]bool),
	})
	if r.activeClip == "" {
		r.activeClip = id
	}
	r.active = s.now()
	r.resetPlaybackForSelection(r.active)
	r.noteAction(m, "register_clip")
	s.publishLocked(r, false)
	// The public response owns its bitmap while later uploads update the room's view.
	view.Ready = slices.Clone(view.Ready)
	view.RelayNeeded = slices.Clone(view.RelayNeeded)
	view.Routes = map[string]string{}
	view.Progress = map[string]float64{}
	s.mu.Unlock()
	reply(w, http.StatusCreated, view)
}

func createSparseFile(path string, size int64) error {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	err = errors.Join(file.Truncate(size), file.Close())
	if err != nil {
		os.Remove(path)
	}
	return err
}

// Both callers open a descriptor under the room lock, then release the lock
// before transferring bytes. Unlinking a deleted clip never recreates its file.
func (s *server) lockChunk(w http.ResponseWriter, req *http.Request) (*room, *member, *clip, int) {
	r, m := s.lockMediaSession(w, req)
	if r == nil {
		return nil, nil, nil, 0
	}
	c := r.clip(req.PathValue("clip"))
	index, err := strconv.Atoi(req.PathValue("index"))
	if c == nil || c.removing || err != nil || index < 0 || index >= len(c.Ready) {
		s.mu.Unlock()
		reject(w, http.StatusNotFound, "分片不存在")
		return nil, nil, nil, 0
	}
	return r, m, c, index
}

func (c *clip) chunkRange(index int) (offset, size int64) {
	offset = int64(index) * c.ChunkSize
	return offset, min(c.ChunkSize, c.Size-offset)
}

func (s *server) uploadChunk(w http.ResponseWriter, req *http.Request) {
	r, m, c, index := s.lockChunk(w, req)
	if r == nil {
		return
	}
	if c.Uploader != m.ID {
		s.mu.Unlock()
		reject(w, http.StatusForbidden, "仅上传者可以传输分片")
		return
	}
	offset, size := c.chunkRange(index)
	if req.ContentLength >= 0 && req.ContentLength != size {
		s.mu.Unlock()
		reject(w, http.StatusBadRequest, "分片大小不匹配")
		return
	}
	if c.Ready[index] {
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.uploadFocus.id != c.ID || (c.PreferDirect && !c.RelayNeeded[index]) {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "此片段正在等待上传许可")
		return
	}
	if c.writing[index] {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "该分片正在上传")
		return
	}
	file, err := os.OpenFile(c.path, os.O_WRONLY, 0)
	if err != nil {
		s.mu.Unlock()
		reject(w, http.StatusInternalServerError, "无法写入分片")
		return
	}
	c.writing[index] = true
	c.openFiles++
	lease := r.uploadFocus.ctx
	s.mu.Unlock()

	// Give an authenticated transfer longer than the metadata request timeout.
	response := http.NewResponseController(w)
	response.SetReadDeadline(time.Now().Add(2 * time.Minute))
	stop := interruptOnFocusChange(lease, response.SetReadDeadline)
	body := http.MaxBytesReader(w, req.Body, size)
	n, writeErr := io.CopyBuffer(io.NewOffsetWriter(file, offset), leasedReader{lease, body}, make([]byte, copyBufferSize))
	stop()
	closeErr := file.Close()

	s.mu.Lock()
	c.writing[index] = false
	s.closeClipFileLocked(c)
	deleted := s.rooms[r.id] != r || c.removing || r.clip(c.ID) != c
	preempted := lease.Err() != nil || (c.PreferDirect && !c.RelayNeeded[index])
	success := !deleted && !preempted && writeErr == nil && closeErr == nil && n == size
	if success {
		c.Ready[index] = true
		r.active = s.now()
		r.broadcast(chunkReady{Type: "chunk_ready", ClipID: c.ID, Index: index})
		s.publishLocked(r, false)
	}
	s.mu.Unlock()

	var large *http.MaxBytesError
	switch {
	case deleted:
		reject(w, http.StatusNotFound, "复盘片段已删除")
	case preempted:
		reject(w, http.StatusConflict, "上传焦点已切换")
	case errors.As(writeErr, &large) || errors.Is(writeErr, io.ErrUnexpectedEOF) || (writeErr == nil && n != size):
		reject(w, http.StatusBadRequest, "分片大小不匹配")
	case !success:
		reject(w, http.StatusInternalServerError, "分片写入中断，请重试")
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

func (s *server) downloadChunk(w http.ResponseWriter, req *http.Request) {
	r, _, c, index := s.lockChunk(w, req)
	if r == nil {
		return
	}
	if !c.Ready[index] {
		s.mu.Unlock()
		reject(w, http.StatusNotFound, "分片尚未就绪")
		return
	}
	if r.downloadFocus.id != c.ID {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "此片段正在等待下载许可")
		return
	}
	file, err := os.Open(c.path)
	lease := r.downloadFocus.ctx
	if err != nil {
		s.mu.Unlock()
		reject(w, http.StatusInternalServerError, "无法读取分片")
		return
	}
	c.openFiles++
	s.mu.Unlock()
	defer func() {
		file.Close()
		s.mu.Lock()
		s.closeClipFileLocked(c)
		s.mu.Unlock()
	}()
	offset, size := c.chunkRange(index)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	stop := interruptOnFocusChange(lease, http.NewResponseController(w).SetWriteDeadline)
	defer stop()
	io.CopyBuffer(w, leasedReader{lease, io.NewSectionReader(file, offset, size)}, make([]byte, copyBufferSize))
}

type chunkReady struct {
	Type   string `json:"type"`
	ClipID string `json:"clipId"`
	Index  int    `json:"index"`
}

type roomCommand struct {
	P2P          *bool
	To           string
	Signal       json.RawMessage
	Indices      []int
	Route        string
	Type         string
	ClipID       string
	ClipIDs      []string
	Progress     float64
	MediaTime    *float64
	Direction    int
	PlaybackRate float64
	ClientTime   float64
	FrameVersion uint64
	StrokeID     string
	Points       []brushPoint
	Deferred     bool
}

type commandError struct {
	Type  string `json:"type"`
	Error string `json:"error"`
}

// Commands from each socket share the room lock with HTTP actions.
func (s *server) command(r *room, m *member, p *peer, cmd roomCommand) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.rooms[r.id] != r || m.peer != p || r.session(m.token) != m {
		return
	}
	now := s.now()
	switch cmd.Type {
	case "rtc_signal":
		r.signal(m, cmd, now)
		return
	case "p2p_mode":
		if cmd.P2P != nil && (p.legacy || m.P2P != *cmd.P2P) {
			p.legacy = false
			m.P2P = *cmd.P2P
			s.publishLocked(r, false)
		}
		return
	case "relay_need":
		if message := s.relayNeed(r, m, cmd); message != "" {
			p.send(commandError{Type: "error", Error: message})
		}
		return
	case "upload_sources":
		if r.setUploadSources(m, cmd.ClipIDs) {
			s.publishLocked(r, false)
		}
		return
	case "ping":
		p.send(clockPong{Type: "pong", ClientTime: cmd.ClientTime, ServerTime: now.UnixMilli()})
		return
	}
	r.finishPlayback(now)
	var message string
	switch cmd.Type {
	case "play", "force_play", "pause", "seek", "set_rate", "step":
		message = r.applyPlaybackCommand(cmd, now)
	case "stroke_start", "stroke_points", "stroke_end", "stroke_undo", "stroke_clear":
		if message := r.applyBrushCommand(m, cmd); message != "" {
			p.send(commandError{Type: "error", Error: message})
		} else {
			r.active = now
		}
		return
	default:
		message = s.applyClipCommand(r, m, cmd)
	}
	if message != "" {
		p.send(commandError{Type: "error", Error: message})
		return
	}
	if s.rooms[r.id] != r {
		return
	}
	if cmd.Type != "media_progress" {
		if cmd.Type == "delete_clip" {
			now = s.now()
		}
		if now.After(r.active) {
			r.active = now
		}
		r.resetPlaybackForSelection(now)
		r.noteAction(m, cmd.Type)
		s.publishLocked(r, cmd.Type == "select_clip" || cmd.Type == "reorder_clips")
	}
}

func (s *server) applyClipCommand(r *room, m *member, cmd roomCommand) string {
	switch cmd.Type {
	case "select_clip":
		if r.clip(cmd.ClipID) == nil {
			return "复盘片段已删除"
		}
		r.activeClip = cmd.ClipID
	case "reorder_clips":
		if len(cmd.ClipIDs) != len(r.clips) {
			return "复盘清单已变化，请重新排序"
		}
		clips := make([]*clip, 0, len(r.clips))
		seen := make(map[string]bool, len(r.clips))
		for _, id := range cmd.ClipIDs {
			c := r.clip(id)
			if c == nil || seen[id] {
				return "复盘清单已变化，请重新排序"
			}
			clips = append(clips, c)
			seen[id] = true
		}
		r.promoteReorderedClip(clips)
		r.clips = clips
	case "delete_clip":
		return s.deleteClipLocked(r, m, cmd.ClipID)
	case "media_progress":
		c := r.clip(cmd.ClipID)
		if c == nil || cmd.Progress < 0 || cmd.Progress > 1 || math.IsNaN(cmd.Progress) ||
			(cmd.Route != "" && cmd.Route != "direct" && cmd.Route != "relay") {
			return "媒体进度无效"
		}
		if c.Progress[m.ID] == cmd.Progress && c.deferred[m.ID] == cmd.Deferred && c.Routes[m.ID] == cmd.Route {
			return ""
		}
		c.Progress[m.ID] = cmd.Progress
		if cmd.Route == "" {
			delete(c.Routes, m.ID)
		} else {
			c.Routes[m.ID] = cmd.Route
		}
		if cmd.Progress == 1 {
			delete(c.requests, m.ID)
		}
		if cmd.Deferred {
			c.deferred[m.ID] = true
		} else {
			delete(c.deferred, m.ID)
		}
		s.publishLocked(r, false)
		return ""
	default:
		return "未知房间操作"
	}
	return ""
}
