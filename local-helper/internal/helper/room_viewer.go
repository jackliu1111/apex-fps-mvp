package helper

import (
	"context"
	"net/http"
	"slices"
	"sync"
	"time"
)

// A member has one live registration per room. Reconnection supersedes
// its earlier epoch. Only the room receives the private control.
type roomViewer struct {
	roomAddress
	Name       string `json:"name"`
	Member     string `json:"member"`
	ViewerID   string `json:"viewerId"`
	CreationID string `json:"creationId,omitempty"`
}

type viewerLease struct {
	roomViewer
	instance string
	control  string
	epoch    uint64
	token    string
	until    time.Time
}

type viewerRegistry struct {
	mu          sync.Mutex
	seats       []viewerLease
	historyPath string
	history     []recentRoom
	stopHistory context.CancelFunc
	changed     chan struct{}
	timer       *time.Timer
	closed      bool
}

// Invalidate the room snapshot without allocating a subscription per tab.
// The next read of /auto-upload is still filtered by the caller's origin.
func (v *viewerRegistry) subscribe() <-chan struct{} {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.closed {
		return nil
	}
	if v.changed == nil {
		v.changed = make(chan struct{})
	}
	return v.changed
}

func (v *viewerRegistry) notify() {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.notifyLocked()
}

func (v *viewerRegistry) notifyLocked() {
	if v.changed != nil {
		close(v.changed)
		v.changed = nil
	}
}

func (v *viewerRegistry) close() {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.closed = true
	if v.stopHistory != nil {
		v.stopHistory()
	}
	if v.timer != nil {
		v.timer.Stop()
	}
	v.seats = nil
	v.notifyLocked()
}

func (v *viewerRegistry) prune(now time.Time) {
	before := len(v.seats)
	v.seats = slices.DeleteFunc(v.seats, func(seat viewerLease) bool { return !now.Before(seat.until) })
	if before != len(v.seats) {
		v.notifyLocked()
	}
}

func (v *viewerRegistry) scheduleExpiryLocked() {
	if len(v.seats) == 0 || v.closed {
		if v.timer != nil {
			v.timer.Stop()
		}
		return
	}
	next := v.seats[0].until
	for _, s := range v.seats[1:] {
		if s.until.Before(next) {
			next = s.until
		}
	}
	if v.timer == nil {
		v.timer = time.AfterFunc(time.Until(next), func() {
			v.mu.Lock()
			defer v.mu.Unlock()
			v.prune(time.Now())
			v.scheduleExpiryLocked()
		})
	} else {
		v.timer.Reset(time.Until(next))
	}
}

func (p LaunchPages) viewerWorkspace(room roomAddress) string {
	switch room.Origin + room.BasePath + "/" {
	case DefaultReviewRoomURL:
		return DefaultWorkspaceURL
	case AltReviewRoomURL, "https://www.fpslocalcut.top:8443/":
		return AltWorkspaceURL
	case p.room:
		return p.workspace
	}
	return ""
}

type viewerProof struct {
	Member string
	Name   string
	Epoch  uint64
}

func validControl(control string) bool {
	return len(control) >= 32 && uploadIDPattern.MatchString(control)
}

func (s *Server) checkGrant(ctx context.Context, room roomAddress, grant string) (viewerProof, error) {
	var proof viewerProof
	if s.staging == nil || grant == "" || !room.valid(s.cfg.ExtraOrigins) || s.cfg.Pages.viewerWorkspace(room) == "" {
		return proof, errUploadGone
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	session := ingestSession{area: s.staging, roomAddress: room, token: grant}
	if err := session.post(ctx, "/viewer-check", struct{}{}, &proof, http.StatusOK); err != nil {
		return proof, err
	}
	if !uploadIDPattern.MatchString(proof.Member) || proof.Name == "" || proof.Epoch == 0 {
		return viewerProof{}, errUploadGone
	}
	return proof, nil
}

func (s *Server) handleRoomViewer(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeRecordings(w, r) {
		return
	}
	var req struct {
		ingestTarget
		Action, Member, Instance, CreationID string
		Epoch                                uint64
	}
	if !decodeUpload(w, r, &req) || req.CreationID != "" && !uploadIDPattern.MatchString(req.CreationID) || req.Pass != "" || !req.valid(s.cfg.ExtraOrigins) || !uploadIDPattern.MatchString(req.Instance) || !uploadIDPattern.MatchString(req.Member) || req.Control != "" && !validControl(req.Control) {
		stageError(w, errUploadRejected)
		return
	}
	if req.Origin != r.Header.Get("Origin") || s.cfg.Pages.viewerWorkspace(req.address()) == "" {
		w.WriteHeader(403)
		return
	}
	view := roomViewer{roomAddress: req.address(), Member: req.Member, Name: req.Name, CreationID: req.CreationID}
	switch req.Action {
	case "announce":
		proof, err := s.checkGrant(r.Context(), view.roomAddress, req.MemberToken)
		if err != nil || proof.Member != view.Member || proof.Name != view.Name || req.Epoch != 0 && proof.Epoch != req.Epoch {
			stageError(w, errUploadGone)
			return
		}
		v, status := s.viewers.register(view, req.Instance, req.MemberToken, req.Control, proof.Epoch)
		if status != 200 {
			w.WriteHeader(status)
			return
		}
		s.confirmBoundMember(view)
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, 200, map[string]string{"viewerId": v.ViewerID, "control": v.control})
	case "forget", "leave":
		if s.viewers.forget(view, req.Instance, req.MemberToken, req.Action == "leave") && req.Action == "leave" && s.binding != nil {
			s.binding.memberLeft(view.roomAddress, view.Member)
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	default:
		stageError(w, errUploadRejected)
	}
}

func (v *viewerRegistry) forget(view roomViewer, instance, token string, leave bool) bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	for i, seat := range v.seats {
		if seat.roomAddress == view.roomAddress && seat.Member == view.Member && seat.instance == instance && TokensEqual(seat.token, token) {
			v.seats = slices.Delete(v.seats, i, i+1)
			if leave {
				v.removeRecentLocked(view.roomAddress, view.Member)
			}
			v.scheduleExpiryLocked()
			v.notifyLocked()
			return true
		}
	}
	return false
}

func (v *viewerRegistry) register(view roomViewer, instance, token, control string, epoch uint64) (viewerLease, int) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.closed {
		return viewerLease{}, 503
	}
	now := time.Now()
	v.prune(now)
	i := slices.IndexFunc(v.seats, func(s viewerLease) bool { return s.roomAddress == view.roomAddress && s.Member == view.Member })
	if i < 0 && len(v.seats) >= 128 {
		return viewerLease{}, 429
	}
	if i >= 0 {
		old := v.seats[i]
		if epoch < old.epoch || epoch == old.epoch && (!TokensEqual(old.token, token) || old.instance != instance) {
			return viewerLease{}, 410
		}
		if epoch == old.epoch {
			v.seats[i].until = now.Add(90 * time.Second)
			v.scheduleExpiryLocked()
			return v.seats[i], 200
		}
	}
	id, err := GenerateToken()
	if err != nil {
		return viewerLease{}, 500
	}
	if control == "" {
		control, err = GenerateToken()
		if err != nil {
			return viewerLease{}, 500
		}
	}
	for j, seat := range v.seats {
		if j != i && TokensEqual(control, seat.control) {
			return viewerLease{}, 409
		}
	}
	view.ViewerID = id
	next := viewerLease{roomViewer: view, instance: instance, token: token, control: control, epoch: epoch, until: now.Add(90 * time.Second)}
	if i < 0 {
		v.seats = append(v.seats, next)
	} else {
		v.seats[i] = next
	}
	v.rememberLocked(view)
	v.scheduleExpiryLocked()
	v.notifyLocked()
	return next, 200
}

func (s *Server) viewerByControl(ctx context.Context, origin, control string) (viewerLease, bool) {
	if !validControl(control) {
		return viewerLease{}, false
	}
	v := &s.viewers
	v.mu.Lock()
	v.prune(time.Now())
	var out viewerLease
	for _, seat := range v.seats {
		if TokensEqual(seat.control, control) && (seat.Origin == origin || s.cfg.Pages.viewerWorkspace(seat.roomAddress) == origin+"/") {
			out = seat
			break
		}
	}
	v.mu.Unlock()
	if out.Member == "" {
		return out, false
	}
	proof, err := s.checkGrant(ctx, out.roomAddress, out.token)
	return out, err == nil && proof.Member == out.Member && proof.Epoch == out.epoch && proof.Name == out.Name
}

func (s *Server) authorizeTarget(ctx context.Context, origin, id string, t *ingestTarget) bool {
	if id != "" {
		if t.Pass != "" || t.MemberToken != "" || s.cfg.Pages.viewerWorkspace(t.address()) != origin+"/" {
			return false
		}
		v, ok := s.viewerByControl(ctx, origin, t.Control)
		if !ok || v.ViewerID != id || v.roomAddress != t.address() || v.Name != t.Name {
			return false
		}
		t.MemberToken = v.token
		t.member = v.Member
		return true
	}
	if t.MemberToken != "" {
		if t.Origin != origin || t.Pass != "" {
			return false
		}
		proof, err := s.checkGrant(ctx, t.address(), t.MemberToken)
		if err != nil || proof.Name != t.Name {
			return false
		}
		t.member = proof.Member
		t.Control = ""
		return true
	}
	return t.Pass != "" && validControl(t.Control)
}

func (s *Server) workspaceViewers(origin string) []roomViewer {
	v := &s.viewers
	v.mu.Lock()
	defer v.mu.Unlock()
	v.prune(time.Now())
	out := []roomViewer{}
	for _, seat := range v.seats {
		if origin == "" || s.cfg.Pages.viewerWorkspace(seat.roomAddress) == origin+"/" {
			out = append(out, seat.roomViewer)
		}
	}
	return out
}

// A /join response is only a reservation. A verified online announcement
// proves the room accepted that member and committed the upload claim.
func (s *Server) confirmBoundMember(view roomViewer) {
	b := s.binding
	if b == nil {
		return
	}
	b.mu.Lock()
	l := b.current
	if l == nil || l.session == nil || l.session.roomAddress != view.roomAddress || l.reservedMember != view.Member || l.ctx.Err() != nil {
		b.mu.Unlock()
		return
	}
	l.reservedMember = ""
	l.session.owner = view.Member
	claimToken := l.session.claim
	b.mu.Unlock()
	s.staging.assignClaim(view.roomAddress, claimToken, view.Member)
	s.viewers.notify()
}

// Only a user who bound by invitation needs a new viewing seat. The original
// pass stays with the helper and the login response goes to the room origin.
func (s *Server) enterBoundRoom(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeRecordings(w, r) {
		return
	}
	var req struct {
		roomAddress
		Control    string
		Generation uint64 `json:"generation"`
	}
	if !decodeUpload(w, r, &req) || req.Origin != r.Header.Get("Origin") || !req.roomAddress.valid(s.cfg.ExtraOrigins) || s.binding == nil {
		stageError(w, errUploadRejected)
		return
	}
	b := s.binding
	b.mu.Lock()
	lease := b.current
	b.mu.Unlock()
	if lease == nil {
		stageError(w, errUploadGone)
		return
	}
	// Serialize retries for this invitation without blocking stop or replacement.
	lease.admitMu.Lock()
	defer lease.admitMu.Unlock()
	b.mu.Lock()
	if b.current != lease || lease.ctx.Err() != nil || lease.session == nil || lease.session.owner != "" || lease.session.roomAddress != req.roomAddress ||
		b.generation != req.Generation || !TokensEqual(req.Control, lease.target.Control) || lease.target.Pass == "" {
		b.mu.Unlock()
		stageError(w, errUploadGone)
		return
	}
	target := lease.session.manualTarget
	claimToken := lease.session.claim
	b.mu.Unlock()
	session := ingestSession{roomAddress: req.roomAddress, area: s.staging}
	var seat struct {
		Room   string `json:"room"`
		Member string `json:"member"`
		Token  string `json:"token"`
		Epoch  uint64 `json:"epoch"`
	}
	if err := session.post(r.Context(), "/join", map[string]string{"name": target.Name, "pass": target.Pass, "claimToken": claimToken, "attempt": lease.attempt}, &seat, http.StatusCreated); err != nil {
		stageError(w, err)
		return
	}
	if seat.Room != target.RoomID || seat.Member == "" || seat.Token == "" {
		stageError(w, errUploadRejected)
		return
	}
	b.mu.Lock()
	if b.current != lease || lease.ctx.Err() != nil {
		b.mu.Unlock()
		session.token = seat.Token
		_ = session.post(r.Context(), "/leave", nil, nil, http.StatusNoContent)
		stageError(w, errUploadGone)
		return
	}
	if lease.session.owner == "" {
		lease.reservedMember = seat.Member
	}
	b.mu.Unlock()
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, seat)
}
