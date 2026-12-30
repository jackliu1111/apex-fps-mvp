package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"hash"
	"io"
	"math"
	"net/http"
	"net/netip"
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
	maxRoomClips   = 128 // Bound playlist state even for tiny files.
	copyBufferSize = 32 * 1024
	sourceGrace    = time.Second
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
	AssistantUploading bool      `json:"assistantUploading,omitempty"`
	AutoCut            *cutRange `json:"autoCut,omitempty"`
	GroupID            string    `json:"groupId,omitempty"`
	SourceGroupID      string    `json:"sourceGroupId,omitempty"`
	SourceNumber       int       `json:"sourceNumber,omitempty"`
	SourceName         string    `json:"sourceName,omitempty"`
	SourceFileName     string    `json:"sourceFileName,omitempty"`
	DisplayName        string    `json:"displayName,omitempty"`
	UploadedAt         int64     `json:"uploadedAt"`

	ID           string             `json:"id"`
	Sender       string             `json:"sender"`
	Recoverable  bool               `json:"recoverable,omitempty"`
	Uploader     string             `json:"uploader"`
	UploaderName string             `json:"uploaderName,omitempty"`
	ChunkSize    int64              `json:"chunkSize"`
	Ready        []bool             `json:"ready"`
	Progress     map[string]float64 `json:"progress"`
	Interrupted  bool               `json:"interrupted"`
	HasSource    bool               `json:"hasSource"`
	CloudPurged  bool               `json:"cloudPurged,omitempty"`
	CloudGen     uint64             `json:"cloudGen,omitempty"`
	PurgeReason  string             `json:"purgeReason,omitempty"`
	RelayNeeded  []bool             `json:"relayNeeded"`
	Routes       map[string]string  `json:"routes"`
}

type clip struct {
	publicClip
	resumeTime           float64
	resumeRate           float64
	room                 *room
	source               netip.Addr
	fingerprint          string
	handoff              *uploadHandoff
	handoffOperations    map[string]bool
	discoveredAt         int64
	ingestOwner          string
	ingestClaim          string
	pinnedAuthor         bool
	awaitingManualSource bool
	committed            bool
	activeRestorer       string
	file                 *clipFile
	removing             bool
	path                 string
	purgeAt              time.Time
	paused               map[string]bool
	deferred             map[string]bool
	requests             map[string][]bool
	writing              []bool // Each chunk can have only one writer. Completed chunks are immutable.

	// The POST must return an ID before the browser can confirm its File
	// over the socket. This short wait never holds a global transfer slot.
	announceUntil time.Time
}

func (r *room) clip(id string) *clip {
	for _, clip := range r.clips {
		if clip.ID == id {
			return clip
		}
	}
	return nil
}

func (r *room) onlineProgress(c *clip) map[string]float64 {
	progress := make(map[string]float64, len(r.members))
	for _, m := range r.members {
		if m.peer != nil {
			progress[m.ID] = c.Progress[m.ID]
		}
	}
	return progress
}

func (r *room) clipView(clip *clip) publicClip {
	view := clip.publicClip
	view.Sender = clip.laneOwner()
	view.AssistantUploading = clip.assisted()
	view.Interrupted = r.interrupted(clip)
	view.Ready = slices.Clone(clip.Ready)
	view.RelayNeeded = slices.Clone(clip.RelayNeeded)
	view.Routes = make(map[string]string)
	view.Progress = r.onlineProgress(clip)
	for _, member := range r.members {
		if member.peer != nil {
			if route := clip.Routes[member.ID]; route != "" {
				view.Routes[member.ID] = route
			}
		}
	}
	return view
}

func (r *room) snapshotClips() []publicClip {
	clips := make([]publicClip, 0, len(r.clips))
	for _, clip := range r.clips {
		clips = append(clips, r.clipView(clip))
	}
	return clips
}

// lockMediaSession returns with s.mu held on successful authentication.
func (s *server) lockMediaSession(w http.ResponseWriter, req *http.Request) (*room, *member) {
	r := s.lockStoredRoom(req.PathValue("id"))
	if r == nil {
		reject(w, http.StatusNotFound, "房间已销毁或不存在")
		return nil, nil
	}
	token, bearer := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	m := r.session(token)
	drainChunk := m != nil && m.draining && req.Method == http.MethodPut && req.PathValue("index") != ""
	if r.ended && !drainChunk {
		s.mu.Unlock()
		reject(w, 404, "房间已结束")
		return nil, nil
	}
	if !bearer || m == nil || (m.draining && !drainChunk) {
		s.mu.Unlock()
		reject(w, http.StatusUnauthorized, "会话已失效")
		return nil, nil
	}
	if !m.mediaConnected(s.now()) {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "请等待房间重新连接")
		return nil, nil
	}
	return r, m
}

func (s *server) registerClip(w http.ResponseWriter, req *http.Request) {
	var input struct {
		clipMetadata
		OperationID    string
		Fingerprint    string
		AutoCut        *cutRange
		RecordingName  string
		RecordingBatch string
		Task           cutReport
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
	if m.ingest {
		metadata.PreferDirect = false
	}
	// A lost POST response must not duplicate a file or give it a new upload time.
	retryable := input.OperationID != ""
	if retryable {
		if len(input.OperationID) > 80 || (!m.ingest && input.Fingerprint == "") {
			s.mu.Unlock()
			reject(w, 400, "无效操作")
			return
		}
		if m.operations == nil {
			m.operations = make(map[string]string)
		}
		if s.replayRegistration(w, r, m, input.OperationID, input.Fingerprint, metadata, input.AutoCut) {
			return
		}
	}
	if len(r.clips) >= maxRoomClips {
		s.mu.Unlock()
		reject(w, http.StatusInsufficientStorage, "本房间存储或片段数量已达上限，请删除已看完的片段再上传")
		return
	}
	source := admissionSource(req)
	if !metadata.PreferDirect {
		if !s.ensureStorageForLocked(r, m, nil, source, metadata.Size) {
			s.mu.Unlock()
			reject(w, http.StatusConflict, "请等待房间重新连接")
			return
		}
		if m.draining {
			s.mu.Unlock()
			reject(w, 401, "投递已停止")
			return
		}
		if retryable && s.replayRegistration(w, r, m, input.OperationID, input.Fingerprint, metadata, input.AutoCut) {
			return
		}
		if reason := s.storageRefusalLocked(r, source, metadata.Size, true); reason != "" {
			s.mu.Unlock()
			reject(w, http.StatusInsufficientStorage, reason)
			return
		}
	}
	id := randomID(12)
	count := (metadata.Size + chunkBytes - 1) / chunkBytes
	uploaderID := m.ID
	ingestOwner := ""
	if m.ingest {
		ingestOwner = m.ID
		if m.claimedBy != "" {
			uploaderID = m.claimedBy
		}
	}
	view := publicClip{
		clipMetadata: metadata, ID: id, Uploader: uploaderID, UploaderName: m.Name, ChunkSize: chunkBytes,
		Ready: make([]bool, count), Progress: map[string]float64{}, HasSource: input.Fingerprint == "" || m.assistantIngest(),
		RelayNeeded: make([]bool, count), Routes: map[string]string{},
	}
	c := &clip{room: r, source: source, ingestOwner: ingestOwner, ingestClaim: m.ingestClaim, pinnedAuthor: m.pinned,
		publicClip: view, writing: make([]bool, count), deferred: make(map[string]bool),
		fingerprint: input.Fingerprint, requests: make(map[string][]bool),
	}
	if metadata.PreferDirect {
		// Publish the first generation before any relay jobs can be scheduled.
		// No disk space is reserved until the first actual relay PUT.
		c.CloudGen = 1
	} else {
		if err := s.allocateClipFileLocked(c, source); err != nil {
			s.mu.Unlock()
			reject(w, http.StatusInternalServerError, "无法创建临时片段文件")
			return
		}
	}
	if retryable {
		m.operations[input.OperationID] = id
		c.awaitingManualSource = !m.ingest && input.AutoCut == nil
	}
	r.active = s.now()
	if !m.ingest || m.assistantIngest() {
		c.describeCut(input.AutoCut)
		if cut := c.AutoCut; cut != nil && cut.TaskID != "" {
			// HTTP can overtake the first WebSocket update after a reconnect.
			task := r.cutTask(m.ID, cut.TaskID)
			if task == nil && cut.TaskID == input.Task.ID {
				r.reportCut(m, input.Task.onRoomClock(r.active))
				task = r.cutTask(m.ID, cut.TaskID)
			}
			if task != nil {
				c.discoveredAt = task.DiscoveredAt
			}
		}
	}
	c.UploadedAt = r.active.UnixMilli()
	r.clips = append(r.clips, c)
	if m.assistantIngest() && c.AutoCut != nil {
		r.groupRecording(c, input.RecordingName, input.RecordingBatch)
	}
	r.arrangementVersion++
	if m.ingest {
		r.extendHandoff(r.active)
	}
	if !c.HasSource {
		c.announceUntil = r.active.Add(sourceGrace)
	}
	if r.activeClip == "" {
		r.activeClip = id
		r.syncPlaybackForSelection(r.active)
		r.noteAction(m, "register_clip")
	}
	s.publishLocked(r, false)
	// The public response owns its bitmap while later uploads update the room's view.
	view = r.clipView(c)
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
	index, ok := c.chunkIndex(req.PathValue("index"))
	if !ok {
		s.mu.Unlock()
		reject(w, http.StatusNotFound, "分片不存在")
		return nil, nil, nil, 0
	}
	return r, m, c, index
}

func (c *clip) chunkIndex(raw string) (int, bool) {
	index, err := strconv.Atoi(raw)
	return index, c != nil && !c.removing && err == nil && index >= 0 && index < len(c.Ready)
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
	if raw := req.Header.Get("X-Clip-Generation"); raw != "" && raw != strconv.FormatUint(c.CloudGen, 10) {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "缓存代次已变化，请重新获取上传许可")
		return
	}
	if !c.isSourceOwner(m) || c.Recoverable && c.activeRestorer == "" || (m.draining && c.ingestOwner != m.ID) {
		s.mu.Unlock()
		reject(w, http.StatusForbidden, "仅上传者可以传输分片")
		return
	}
	s.acceptChunkLocked(w, req, c, index, chunkSender{member: m})
}

type chunkSender struct {
	member *member
	ticket *uploadHandoff
}

func (sender chunkSender) current(c *clip, now time.Time) bool {
	if h := sender.ticket; h != nil {
		return c.handoff == h && h.state == uploadActive && h.generation == c.CloudGen && !h.expired(now)
	}
	m := sender.member
	if m == nil || c.room.session(m.token) != m || (m.assistantIngest() && !m.mediaConnected(now)) || (m.draining && c.ingestOwner != m.ID) {
		return false
	}
	return c.isSourceOwner(m)
}

func (s *server) acceptChunkLocked(w http.ResponseWriter, req *http.Request, c *clip, index int, sender chunkSender) {
	r := c.room
	m := sender.member
	offset, size := c.chunkRange(index)
	if (sender.ticket != nil || req.ContentLength >= 0) && req.ContentLength != size {
		s.mu.Unlock()
		reject(w, http.StatusBadRequest, "分片大小不匹配")
		return
	}
	if h := sender.ticket; h != nil {
		if h.state == uploadComplete {
			s.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if h.state != uploadActive {
			s.mu.Unlock()
			reject(w, 409, "助手未接管或已暂停上传")
			return
		}
	}
	if c.CloudPurged || c.file != nil && c.file.deleting {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "服务端中转缓存已清理，请点击一键补传")
		return
	}
	if c.Ready[index] {
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if lane := r.uploadFocus.lane(c.ID); lane == nil || sender.ticket != nil && lane.draining || (c.PreferDirect && !c.RelayNeeded[index]) {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "此片段正在等待上传许可")
		return
	}
	if c.writing[index] {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "该分片正在上传")
		return
	}
	if c.file == nil {
		gen := c.CloudGen
		src := admissionSource(req)
		if !s.ensureStorageForLocked(r, m, c, src, c.Size) {
			s.mu.Unlock()
			reject(w, http.StatusConflict, "请等待房间重新连接")
			return
		}
		if c.removing || c.CloudPurged || r.clip(c.ID) != c || c.CloudGen != gen || c.file != nil || c.Ready[index] || c.writing[index] || !c.isSourceOwner(m) || r.uploadFocus.lane(c.ID) == nil || c.PreferDirect && !c.RelayNeeded[index] {
			s.mu.Unlock()
			reject(w, http.StatusConflict, "片段状态已变化，请重试")
			return
		}
		if c.file == nil {
			if reason := s.storageRefusalLocked(r, src, c.Size, false); reason != "" {
				s.mu.Unlock()
				reject(w, http.StatusInsufficientStorage, reason)
				return
			}
			if err := s.allocateClipFileLocked(c, src); err != nil {
				s.mu.Unlock()
				reject(w, http.StatusInternalServerError, "无法创建临时片段文件")
				return
			}
		}
		if r.uploadFocus.lane(c.ID) == nil {
			s.mu.Unlock()
			reject(w, http.StatusConflict, "此片段正在等待上传许可")
			return
		}
		if c.writing[index] {
			s.mu.Unlock()
			reject(w, http.StatusConflict, "该分片正在上传")
			return
		}
	}
	cf := c.file
	file, err := os.OpenFile(cf.path, os.O_WRONLY, 0)
	if err != nil {
		s.mu.Unlock()
		reject(w, http.StatusInternalServerError, "无法写入分片")
		return
	}
	c.writing[index] = true
	c.announceUntil = time.Time{}
	c.awaitingManualSource = false
	cf.openFiles++
	lease := r.uploadFocus.lane(c.ID).begin()
	var writer io.Writer = io.NewOffsetWriter(file, offset)
	var digest hash.Hash
	var expected [sha256.Size]byte
	if sender.ticket != nil {
		digest = sha256.New()
		expected = sender.ticket.hashes[index]
		writer = io.MultiWriter(writer, digest)
	}
	s.mu.Unlock()

	// Give an authenticated transfer longer than the metadata request timeout.
	response := http.NewResponseController(w)
	response.SetReadDeadline(time.Now().Add(2 * time.Minute))
	stop := interruptOnFocusChange(lease, response.SetReadDeadline)
	body := http.MaxBytesReader(w, req.Body, size)
	n, writeErr := io.CopyBuffer(writer, leasedReader{lease, newRateLimitedReader(lease, body, parseRateLimit(req), time.Now)}, make([]byte, copyBufferSize))
	stop()
	closeErr := file.Close()
	mismatch := digest != nil && writeErr == nil && n == size && !slices.Equal(digest.Sum(nil), expected[:])

	s.mu.Lock()
	c.writing[index] = false
	s.closeBackingFileLocked(cf)
	deleted := s.rooms[r.id] != r || c.removing || r.clip(c.ID) != c || c.file != cf
	preempted := !sender.current(c, s.now()) || lease.Err() != nil || (c.PreferDirect && !c.RelayNeeded[index])
	success := !deleted && !preempted && !mismatch && writeErr == nil && closeErr == nil && n == size
	if lane := r.uploadFocus.lane(c.ID); lane != nil {
		lane.finish(lease, success)
	}
	if success {
		c.Ready[index] = true
		r.active = s.now()
		if m != nil && m.ingest {
			r.extendHandoff(r.active)
		}
		if c.fullyUploaded() {
			if c.handoff != nil {
				c.finishHandoff(r.active)
			}
			if c.activeRestorer != "" {
				c.HasSource = false
			}
			c.Recoverable = false
			c.committed = true
			c.activeRestorer = ""
		}
		s.refreshAutoPurgeLocked(r, c, r.active)
		r.broadcast(chunkReady{Type: "chunk_ready", ClipID: c.ID, Index: index})
		if !r.supportsMediaDeltas() || c.fullyUploaded() {
			s.publishLocked(r, false)
		} else {
			s.publishLocked(nil, false)
		}
	} else if r.uploadFocus.draining && r.uploadFocus.inFlight == 0 {
		s.publishLocked(nil, false)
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
	case mismatch:
		reject(w, http.StatusUnprocessableEntity, "上传分片与已确认的成片不一致")
	case !success:
		reject(w, http.StatusInternalServerError, "分片写入中断，请重试")
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

func (s *server) downloadChunk(w http.ResponseWriter, req *http.Request) {
	r, m, c, index := s.lockChunk(w, req)
	if r == nil {
		return
	}
	if m.assistantIngest() {
		s.mu.Unlock()
		reject(w, http.StatusForbidden, "助手投递会话不能下载复盘片段")
		return
	}
	if c.CloudPurged || c.file == nil || c.file.unlinked || c.file.deleting || !c.Ready[index] {
		s.mu.Unlock()
		reject(w, http.StatusNotFound, "分片尚未就绪")
		return
	}
	if r.downloadFocus.lane(c.ID) == nil {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "此片段正在等待下载许可")
		return
	}
	cf := c.file
	file, err := os.Open(cf.path)
	if err != nil {
		s.mu.Unlock()
		reject(w, http.StatusInternalServerError, "无法读取分片")
		return
	}
	cf.openFiles++
	lease := r.downloadFocus.lane(c.ID).begin()
	s.mu.Unlock()
	offset, size := c.chunkRange(index)
	rate := parseRateLimit(req)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	response := http.NewResponseController(w)
	response.SetWriteDeadline(time.Now().Add(downloadDeadlineFor(size, rate)))
	dlCtx, cancelDL := context.WithCancel(req.Context())
	defer cancelDL()
	stopLease := context.AfterFunc(lease, cancelDL)
	defer stopLease()
	stop := interruptOnFocusChange(lease, response.SetWriteDeadline)
	reader := newRateLimitedReader(dlCtx, leasedReader{lease, io.NewSectionReader(file, offset, size)}, rate, s.now)
	n, copyErr := io.CopyBuffer(w, reader, make([]byte, copyBufferSize))
	stop()
	file.Close()
	s.mu.Lock()
	if lane := r.downloadFocus.lane(c.ID); lane != nil {
		lane.finishDownload(lease, copyErr == nil && n == size)
	}
	s.closeBackingFileLocked(cf)
	if r.downloadFocus.draining && r.downloadFocus.inFlight == 0 {
		s.publishLocked(nil, false)
	}
	s.mu.Unlock()
}

type chunkReady struct {
	Type   string `json:"type"`
	ClipID string `json:"clipId"`
	Index  int    `json:"index"`
}

type roomCommand struct {
	Task               cutReport
	GroupByDiscovery   *bool
	EditID             uint64
	Op                 string
	ArrangementVersion *uint64
	GroupID            string
	TargetGroupID      string
	BeforeID           string
	Name               string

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
	X            *float64
	Y            *float64
	AutoPaused   bool
	Deferred     bool
}

// Only the submitting editor receives this result. The normal shared
// snapshot contains no other member's pending dialog state.
type arrangementResult struct {
	Type   string `json:"type"`
	EditID uint64 `json:"editId"`
	Error  string `json:"error,omitempty"`
}

type commandError struct {
	Type  string `json:"type"`
	Error string `json:"error"`
}

// Commands from each socket share the room lock with HTTP actions.
func (s *server) command(r *room, m *member, p *peer, cmd roomCommand) {
	if cmd.Type == "delete_clip" || cmd.Type == "delete_clips" {
		s.deleteClips(r, m, p, cmd)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.rooms[r.id] != r || m.peer != p || r.session(m.token) != m {
		return
	}
	if m.ingest && cmd.Type != "upload_sources" && cmd.Type != "ping" {
		p.send(commandError{Type: "error", Error: "投递会话不支持该房间操作"})
		return
	}
	now := s.now()
	switch cmd.Type {
	case "cut_status":
		if r.reportCut(m, cmd.Task.onRoomClock(now)) {
			r.broadcast(r.snapshot())
		}
		return
	case "set_discovery_grouping":
		if r.host != m.ID || cmd.GroupByDiscovery == nil {
			p.send(commandError{Type: "error", Error: "仅房主可切换按发现时间分局"})
			return
		}
		if r.groupByDiscovery != *cmd.GroupByDiscovery {
			r.groupByDiscovery = *cmd.GroupByDiscovery
			r.active = now
			r.broadcast(r.snapshot())
		}
		return
	case "edit_arrangement", "reorder_clips":
		if message := r.editArrangement(cmd); message != "" {
			if cmd.EditID != 0 {
				p.send(arrangementResult{Type: "arrangement_result", EditID: cmd.EditID, Error: message})
			} else {
				p.send(commandError{Type: "error", Error: message})
			}
			p.send(r.snapshot())
			return
		}
		r.active = now
		r.arrangementVersion++
		// An edit can redirect the next batch without taking the current
		// transfer away from this or any other room.
		s.publishLocked(r, false)
		if cmd.EditID != 0 {
			p.send(arrangementResult{Type: "arrangement_result", EditID: cmd.EditID})
		}
		return
	case "rtc_signal":
		r.signal(m, cmd, now)
		return
	case "laser_move", "laser_end":
		r.applyLaserCommand(m, cmd, now)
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
		if r.setUploadSources(m, cmd.ClipIDs, cmd.ClipID) {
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
	if cmd.Type != "media_progress" {
		r.active = now
		r.syncPlaybackForSelection(now)
		r.noteAction(m, cmd.Type)
		s.publishLocked(r, cmd.Type == "select_clip")
	}
}

func (s *server) applyClipCommand(r *room, m *member, cmd roomCommand) string {
	switch cmd.Type {
	case "select_clip":
		if c := r.clip(cmd.ClipID); c == nil || c.removing {
			return "复盘片段已删除"
		}
		if r.nextClip != "" && cmd.ClipID != r.activeClip {
			r.nextClip = ""
			r.arrangementVersion++
		}
		if cmd.ClipID != r.activeClip {
			r.clearAllLasers()
		}
		r.activeClip = cmd.ClipID
	case "media_progress":
		c := r.clip(cmd.ClipID)
		if c == nil || cmd.Progress < 0 || cmd.Progress > 1 || math.IsNaN(cmd.Progress) ||
			(cmd.Route != "" && cmd.Route != "direct" && cmd.Route != "relay") {
			return "媒体进度无效"
		}
		pauseChanged := c.paused[m.ID] != cmd.AutoPaused
		if pauseChanged {
			if c.paused == nil {
				c.paused = map[string]bool{}
			}
			c.paused[m.ID] = cmd.AutoPaused
		}
		if !pauseChanged && c.Progress[m.ID] == cmd.Progress && c.deferred[m.ID] == cmd.Deferred && c.Routes[m.ID] == cmd.Route {
			return ""
		}
		// A change of route or demand also changes the relay plan, which
		// must be recomputed and distributed with a complete snapshot.
		snapshotNeeded := pauseChanged || c.Routes[m.ID] != cmd.Route || c.deferred[m.ID] != cmd.Deferred ||
			(c.PreferDirect && (cmd.Progress == 1 || c.Progress[m.ID] == 1)) || !r.supportsMediaDeltas()
		if f := r.downloadFocus.lane(c.ID); f != nil && (f.inFlight > 0 || f.awaitingCommit) &&
			(!c.isSourceOwner(m) || !c.HasSource) && cmd.Route != "direct" && cmd.Progress > c.Progress[m.ID] {
			f.served, f.awaitingCommit = true, false
		}
		// Direct transfers bypass the chunk upload handler. Only advancing
		// progress from a receiver counts, not a route change or a heartbeat.
		if c.PreferDirect && cmd.Route == "direct" && !c.isSourceOwner(m) && cmd.Progress > c.Progress[m.ID] {
			r.active = s.now()
		}
		c.Progress[m.ID] = cmd.Progress
		if cmd.Progress > 0 {
			c.awaitingManualSource = false
		}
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
		s.refreshAutoPurgeLocked(r, c, s.now())
		if snapshotNeeded {
			s.publishLocked(r, false)
		} else {
			r.publishProgress(c)
			s.publishLocked(nil, false)
		}
		return ""
	default:
		return "未知房间操作"
	}
	return ""
}
