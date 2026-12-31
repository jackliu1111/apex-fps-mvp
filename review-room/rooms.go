package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"net/netip"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	maxMembers      = 6
	reconnectGrace  = 30 * time.Second
	hostGrace       = 10 * time.Second
	maxDisconnected = 2 * maxMembers
	idleTimeout     = 6 * time.Hour

	socketReplaced websocket.StatusCode = 4000
	sessionEnded   websocket.StatusCode = 4001
	webUpdate      websocket.StatusCode = 4002
	roomFull       websocket.StatusCode = 4003
	roomExpired    websocket.StatusCode = 4004

	passAlphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
)

var colors = []string{"#f47e65", "#6ec8dd", "#e8bd58", "#90cf81", "#b59bf2", "#f29ec4"}

type member struct {
	publicMember
	token                   string
	viewerGrant             string
	socketAttempt           string
	admissionKey            admissionAttempt
	everConnected           bool      // False while an admitted seat has not opened its first socket.
	graceUntil              time.Time // Admission or reconnect deadline while there is no socket.
	peer                    *peer
	updating                bool
	claimCode, claimAttempt string
	pendingIngest           string
	claimUntil              time.Time
	operations              map[string]string
	ingest                  bool
	manual, draining        bool
	ingestClaim             string
	claimedBy               string
	pinned                  bool
}

func (m *member) assistantIngest() bool {
	return m.ingest && m.ingestClaim != ""
}

func (m *member) mediaConnected(now time.Time) bool {
	return m.peer != nil || (m.assistantIngest() && now.Before(m.graceUntil))
}

func (m *member) occupiesSeat() bool {
	return !m.ingest && (!m.everConnected || m.peer != nil)
}

type peer struct {
	mediaDeltas     bool
	pendingProgress *progressUpdate
	legacy          bool // Did not declare support for relay_need in the authentication frame.
	signals         signalLimit
	lasers          laserLimit
	updates         chan any
	ended           chan websocket.StatusCode
}

func (p *peer) end(code websocket.StatusCode) {
	select {
	case p.ended <- code:
	default:
	}
}

func (p *peer) send(update any) {
	if _, ok := update.(snapshot); ok {
		// A snapshot is an ordering boundary. Later progress must follow it.
		p.pendingProgress = nil
	}
	select {
	case p.updates <- update:
	default:
		// Reconnect with a fresh snapshot if a peer falls too far behind.
		p.end(websocket.StatusTryAgainLater)
	}
}

// A mixed-version room keeps full snapshots until every connected tab
// can apply transfer deltas. Rejoining always starts with a snapshot.
func (r *room) supportsMediaDeltas() bool {
	for _, m := range r.members {
		if m.peer != nil && !m.peer.mediaDeltas {
			return false
		}
	}
	for _, m := range r.ingests {
		if m.peer != nil && !m.peer.mediaDeltas {
			return false
		}
	}
	return true
}

type progressUpdate struct {
	Type     string                        `json:"type"`
	Progress map[string]map[string]float64 `json:"progress"`
}

// Each socket has at most one queued progress message between snapshots.
// A newer report replaces only the corresponding clip's member percentages.
// The writer detaches this batch under s.mu before encoding it.
func (r *room) publishProgress(c *clip) {
	progress := r.onlineProgress(c)
	for _, m := range r.members {
		p := m.peer
		if p == nil {
			continue
		}
		if p.pendingProgress == nil {
			p.pendingProgress = &progressUpdate{Type: "media_progress", Progress: make(map[string]map[string]float64)}
			p.send(p.pendingProgress)
		}
		p.pendingProgress.Progress[c.ID] = progress
	}
}

type snapshot struct {
	AssistantUpload    bool             `json:"assistantUpload"`
	GroupByDiscovery   bool             `json:"groupByDiscovery"`
	DiscoveryGroups    []discoveryGroup `json:"discoveryGroups,omitempty"`
	CutTasks           []cutTask        `json:"cutTasks,omitempty"`
	Groups             []clipGroup      `json:"groups"`
	ArrangementVersion uint64           `json:"arrangementVersion"`
	NextClip           string           `json:"nextClip"`
	PreloadOrder       []string         `json:"preloadOrder"`

	StunURLs          []string       `json:"stunUrls"`
	Strokes           []brushStroke  `json:"strokes"`
	ParallelUploads   []string       `json:"parallelUploads,omitempty"`
	ParallelDownloads []string       `json:"parallelDownloads,omitempty"`
	UploadFocus       string         `json:"uploadFocus"`
	DownloadFocus     string         `json:"downloadFocus"`
	DrainUpload       bool           `json:"drainUpload,omitempty"`
	DrainDownload     bool           `json:"drainDownload,omitempty"`
	Clips             []publicClip   `json:"clips"`
	ActiveClip        string         `json:"activeClip"`
	Playback          playbackState  `json:"playback"`
	Host              string         `json:"host"`
	Updating          []string       `json:"updating,omitempty"`
	Members           []publicMember `json:"members"`
}

type publicMember struct {
	RetryP2P bool   `json:"retryP2P,omitempty"`
	P2P      bool   `json:"p2p"`
	ID       string `json:"id"`
	Name     string `json:"name"`
	Color    string `json:"color"`
	Online   bool   `json:"online"`
	// Pending marks an admitted seat that has not connected yet. It still
	// counts toward maxMembers, so it is published to keep the seat count honest.
	Pending bool `json:"pending"`
}

type room struct {
	server                     *server
	groupByDiscovery           bool
	cutTasks                   []cutTask
	stunURLs                   []string
	id, pass, host             string
	hostUntil                  time.Time
	ended                      bool
	identities                 map[string]*viewerIdentity
	members                    []*member // Admission order determines host succession.
	ingests                    []*member // Workspace upload sessions; do not occupy viewing seats.
	handoff                    *hostHandoff
	active                     time.Time
	clips                      []*clip
	groups                     []clipGroup
	recordings                 map[recordingKey]*recordingSeries
	arrangementVersion         uint64
	nextClip                   string
	usesArrangement            bool
	storageBytes               int64
	activeClip                 string
	uploadFocus, downloadFocus transferFocus
	playback                   playbackState
	brushFrame                 uint64
	strokes                    []brushStroke
	lasers                     map[string]string
}

type server struct {
	slot, slotState          string
	creating                 int
	stunURLs                 []string
	corsOrigins              []string
	trustLocalProxy          bool
	mu                       sync.Mutex // Serializes admission, presence changes and publication order.
	admissionLimits          admissionLimits
	admissions               map[admissionAttempt]pendingAdmission
	createMu                 sync.Mutex
	rooms                    map[string]*room
	root, key                string
	now                      func() time.Time
	sweepInterval            time.Duration
	limits                   storageLimits
	storageBytes             int64
	sourceBytes              map[netip.Addr]int64
	fileSeq                  uint64
	autoPurgeDelay           time.Duration
	retiredStorage           []retiredStorage
	cleanupMu                sync.Mutex
	uploadRoom, downloadRoom *room

	slowUploadRoom, slowDownloadRoom *room
}

func secretEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func randomID(size int) string {
	b := make([]byte, size)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func randomPass(length int) string {
	const limit = 256 - (256 % len(passAlphabet))
	out := make([]byte, 0, length)
	buf := make([]byte, length*2)
	for len(out) < length {
		rand.Read(buf)
		for _, v := range buf {
			if int(v) >= limit {
				continue
			}
			out = append(out, passAlphabet[int(v)%len(passAlphabet)])
			if len(out) == length {
				break
			}
		}
	}
	return string(out)
}

func (r *room) reserveSeat(m *member) bool {
	used := map[string]bool{}
	occupied := 0
	for _, other := range r.members {
		if other != m && other.occupiesSeat() {
			occupied++
			if occupied >= maxMembers {
				return false
			}
			used[other.Color] = true
		}
	}
	if m.Color != "" && !used[m.Color] {
		return true
	}
	for _, color := range colors {
		if !used[color] {
			m.Color = color
			return true
		}
	}
	return false
}

func (r *room) admit(name string, now time.Time) *member {
	m := &member{
		publicMember: publicMember{ID: randomID(12), Name: name},
		token:        randomID(32),
		graceUntil:   now.Add(reconnectGrace),
	}
	if !r.reserveSeat(m) {
		return nil
	}
	r.issueIdentity(m)
	r.members = append(r.members, m)
	r.active = now
	for _, c := range r.clips {
		c.purgeAt = time.Time{}
	}
	return m
}

func (r *room) session(token string) *member {
	for _, m := range r.members {
		if secretEqual(m.token, token) {
			return m
		}
	}
	for _, m := range r.ingests {
		if secretEqual(m.token, token) {
			return m
		}
	}
	return nil
}

func (r *room) remove(m *member) {
	if r.server != nil {
		r.server.forgetAdmissionLocked(m)
	}
	for _, c := range r.clips {
		if c.Uploader == m.ID && c.handoff != nil && c.handoff.state == uploadPending {
			c.handoff = nil
		}
	}
	r.cutTasks = slices.DeleteFunc(r.cutTasks, func(task cutTask) bool { return task.Member == m.ID })
	r.clearLaser(m.ID)
	r.resetTransfers(m)
	if m.peer != nil {
		m.peer.end(sessionEnded)
	}
	if m.ingest {
		if index := slices.Index(r.ingests, m); index >= 0 {
			r.ingests = slices.Delete(r.ingests, index, index+1)
		}
		return
	}
	if !m.everConnected {
		delete(r.identities, m.ID)
	}
	if index := slices.Index(r.members, m); index >= 0 {
		r.members = slices.Delete(r.members, index, index+1)
	}
	if r.host == m.ID {
		r.host, r.hostUntil = "", time.Time{}
	}
}

func (r *room) publish() {
	if r.host == "" {
		for _, m := range r.members {
			if m.peer != nil {
				r.host = m.ID
				break
			}
		}
	}
	r.broadcast(r.snapshot())
}

func (r *room) snapshot() snapshot {
	state := snapshot{
		AssistantUpload:  true,
		GroupByDiscovery: r.groupByDiscovery, DiscoveryGroups: r.discoveryGroups(),
		Groups: append([]clipGroup{}, r.groups...), ArrangementVersion: r.arrangementVersion,
		NextClip: r.nextClip, PreloadOrder: r.preloadOrder(),
		StunURLs: append([]string{}, r.stunURLs...),
		Host:     r.host, Members: make([]publicMember, 0, len(r.members)),
		Clips: r.snapshotClips(), ActiveClip: r.activeClip, Playback: r.playback,
		ParallelUploads: r.uploadFocus.parallelIDs(), ParallelDownloads: r.downloadFocus.parallelIDs(),
		UploadFocus: r.uploadFocus.id, DownloadFocus: r.downloadFocus.id,
		DrainUpload: r.uploadFocus.draining, DrainDownload: r.downloadFocus.draining,
		Strokes: r.snapshotStrokes(),
	}
	for _, m := range r.members {
		if !m.occupiesSeat() {
			if m.updating {
				state.Updating = append(state.Updating, m.ID)
			}
			continue
		}
		pm := m.publicMember
		pm.Online = m.peer != nil
		pm.Pending = !m.everConnected
		state.Members = append(state.Members, pm)
	}
	for _, task := range r.cutTasks {
		if slices.ContainsFunc(state.Members, func(m publicMember) bool { return m.ID == task.Member }) {
			state.CutTasks = append(state.CutTasks, task)
		}
	}
	return state
}

func (r *room) broadcast(update any) {
	for _, m := range r.members {
		if m.peer != nil {
			m.peer.send(update)
		}
	}
	for _, m := range r.ingests {
		if m.peer != nil {
			m.peer.send(update)
		}
	}
}

func (s *server) destroyLocked(r *room) {
	delete(s.rooms, r.id)
	r.uploadFocus.revokeAll(time.Time{})
	r.downloadFocus.revokeAll(time.Time{})
	s.publishLocked(nil, false)
	retired := retiredStorage{dir: filepath.Join(s.root, r.id)}
	for _, c := range r.clips {
		if c.file != nil {
			retired.files = append(retired.files, c.file)
		}
	}
	for _, m := range r.members {
		s.forgetAdmissionLocked(m)
		if m.peer != nil {
			retired.peers = append(retired.peers, m.peer)
		}
	}
	for _, m := range r.ingests {
		if m.peer != nil {
			retired.peers = append(retired.peers, m.peer)
		}
	}
	s.retiredStorage = append(s.retiredStorage, retired)
}

// Called under s.mu both by the sweeper and on access.
func (s *server) expireLocked(r *room, now time.Time) bool {
	if !now.Before(r.active.Add(idleTimeout)) {
		s.destroyLocked(r)
		return true
	}
	changed := false
	if !r.hostUntil.IsZero() && !now.Before(r.hostUntil) {
		r.host, r.hostUntil = "", time.Time{}
		changed = true
	}
	for _, c := range r.clips {
		if c.handoff != nil && c.handoff.expired(now) {
			changed = c.revokeHandoff() || changed
		}
		if !c.announceUntil.IsZero() && !now.Before(c.announceUntil) {
			if c.activeRestorer != "" {
				c.activeRestorer = ""
				c.HasSource = false
			}
			c.announceUntil = time.Time{}
			changed = true
		}
	}
	for i := len(r.members) - 1; i >= 0; i-- {
		m := r.members[i]
		if m.peer == nil && !now.Before(m.graceUntil) {
			r.remove(m)
			changed = true
		}
	}
	if changed {
		for _, c := range r.clips {
			s.refreshAutoPurgeLocked(r, c, now)
		}
	}
	for i := len(r.ingests) - 1; i >= 0; i-- {
		m := r.ingests[i]
		if m.peer == nil && !now.Before(m.graceUntil) {
			r.remove(m)
			changed = true
		}
	}
	if r.handoff != nil && !now.Before(r.handoff.expiresAt) {
		r.handoff = nil
	}
	if r.shouldDestroy(now) {
		s.destroyLocked(r)
		return true
	}
	if changed {
		s.publishLocked(r, false)
	}
	return false
}

// lockRoom acquires s.mu and returns the live room with the lock held.
// If the room is missing or expires on this access, it releases the lock and returns nil.
func (s *server) lockRoom(id string) *room {
	r := s.lockStoredRoom(id)
	if r != nil && r.ended {
		s.mu.Unlock()
		return nil
	}
	return r
}

func (s *server) lockStoredRoom(id string) *room {
	s.mu.Lock()
	r := s.rooms[id]
	if r == nil {
		s.mu.Unlock()
		return nil
	}
	if s.expireLocked(r, s.now()) {
		s.mu.Unlock()
		s.cleanupStorage()
		return nil
	}
	return r
}

func (s *server) sweepLocked() {
	now := s.now()
	s.pruneAdmissionsLocked(now)
	reschedule := false
	for _, r := range s.rooms {
		if s.expireLocked(r, now) {
			continue
		}
		// Reconsider stalled requests even without a competing room. Normal
		// grant reassignment cancels an expired drain's HTTP reads/writes.
		if r.uploadFocus.drainExpired(now) || r.downloadFocus.drainExpired(now) {
			reschedule = true
		}
		if f := &r.downloadFocus; !f.draining && f.awaitingCommit && now.Sub(f.since) >= maxFirstChunkWait {
			f.awaitingCommit = false
			reschedule = true
		}
	}
	if reschedule || len(s.rooms) > 1 {
		// A peer that never starts a transfer cannot hold an idle lane.
		s.publishLocked(nil, false)
	}
}

func (s *server) sweep() {
	s.mu.Lock()
	s.sweepLocked()
	s.mu.Unlock()
	s.cleanupStorage()
	s.runDueAutoPurges()
}

func (s *server) reap(ctx context.Context) {
	interval := s.sweepInterval
	if interval <= 0 {
		interval = time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			s.sweep()
		case <-ctx.Done():
			return
		}
	}
}
