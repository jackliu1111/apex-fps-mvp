package main

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/jackliu1111/apex-fps-mvp/site"
)

//go:embed web/*
var assets embed.FS

func (s *server) handler() http.Handler {
	mux := http.NewServeMux()
	files, err := fs.Sub(assets, "web")
	if err != nil {
		panic(err)
	}
	cut := http.FileServerFS(site.CutAssets)
	mux.Handle("GET /cut/", http.StripPrefix("/cut", cut))
	mux.Handle("GET /assets/", cut)
	static := http.FileServerFS(files)
	etags := embeddedETags(files)
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if name == "" {
			name = "index.html"
		}
		if name != "index.html" || r.URL.Path == "/" {
			if tag, ok := etags[name]; ok {
				w.Header().Set("ETag", tag)
			}
		}
		static.ServeHTTP(w, r)
	})
	mux.HandleFunc("GET /api/config", func(w http.ResponseWriter, r *http.Request) {
		reply(w, http.StatusOK, map[string]bool{"keyRequired": s.key != ""})
	})
	mux.HandleFunc("POST /api/rooms", s.createRoom)
	mux.HandleFunc("POST /api/rooms/workspace", s.createWorkspaceRoom)
	mux.HandleFunc("POST /api/rooms/{id}/join", s.joinRoom)
	mux.HandleFunc("POST /api/rooms/{id}/ingest", s.joinWorkspaceIngest)
	mux.HandleFunc("POST /api/rooms/{id}/handoff", s.claimHostHandoff)
	mux.HandleFunc("POST /api/rooms/{id}/leave", s.leave)
	mux.HandleFunc("GET /api/rooms/{id}/socket", s.socket)
	mux.HandleFunc("POST /api/rooms/{id}/cancel-upload", s.cancelUpload)
	mux.HandleFunc("POST /api/rooms/{id}/clips", s.registerClip)
	mux.HandleFunc("POST /api/rooms/{id}/clips/{clip}/source", s.validateUploadSource)
	mux.HandleFunc("POST /api/rooms/{id}/clips/{clip}/verify", s.verifyCachedCopy)
	mux.HandleFunc("POST /api/rooms/{id}/clips/{clip}/restore", s.restoreClipSource)
	mux.HandleFunc("PUT /api/rooms/{id}/clips/{clip}/chunks/{index}", s.uploadChunk)
	mux.HandleFunc("GET /api/rooms/{id}/clips/{clip}/chunks/{index}", s.downloadChunk)
	return s.withCORS(mux)
}

func embeddedETags(files fs.FS) map[string]string {
	etags := make(map[string]string)
	_ = fs.WalkDir(files, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := fs.ReadFile(files, name)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(data)
		etags[name] = `"` + hex.EncodeToString(sum[:16]) + `"`
		return nil
	})
	return etags
}

func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func reject(w http.ResponseWriter, status int, message string) {
	reply(w, status, map[string]string{"error": message})
}

type admission struct {
	Room   string `json:"room"`
	Invite string `json:"invite"`
	Pass   string `json:"pass"`
	Token  string `json:"token"`
	Member string `json:"member"`
}

func newAdmission(r *room, m *member) admission {
	return admission{
		Room:   r.id,
		Invite: "/?room=" + r.id,
		Pass:   r.pass,
		Token:  m.token,
		Member: m.ID,
	}
}

type admissionInput struct {
	Name string
	Key  string
	Pass string
}

func decodeAdmission(w http.ResponseWriter, req *http.Request) (admissionInput, bool) {
	var input admissionInput
	if json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&input) != nil {
		reject(w, http.StatusBadRequest, "请求格式错误")
		return input, false
	}
	input.Name = strings.TrimSpace(input.Name)
	if input.Name == "" || utf8.RuneCountInString(input.Name) > 32 {
		reject(w, http.StatusBadRequest, "请输入 1 至 32 个字符的昵称")
		return input, false
	}
	return input, true
}

func (s *server) createRoom(w http.ResponseWriter, req *http.Request) {
	input, ok := decodeAdmission(w, req)
	if !ok {
		return
	}
	key := admissionKey{source: admissionSource(req)}
	s.mu.Lock()
	now := s.now()
	wait := s.admissionLimits.create.retryAfter(key, now)
	if wait == 0 {
		s.admissionLimits.create.record(key, now)
	}
	s.mu.Unlock()
	if wait > 0 {
		rejectLimitedAdmission(w, wait)
		return
	}
	if s.key != "" && !secretEqual(input.Key, s.key) {
		reject(w, http.StatusForbidden, "建房密钥错误")
		return
	}
	roomID := randomID(12)
	if err := os.Mkdir(filepath.Join(s.root, roomID), 0700); err != nil {
		reject(w, http.StatusInternalServerError, "无法创建房间临时目录")
		return
	}
	r := &room{
		id: roomID, pass: randomPass(8), stunURLs: s.stunURLs,
		playback: playbackState{State: playbackPaused, PlaybackRate: 1},
	}
	s.mu.Lock()
	s.rooms[r.id] = r
	m := r.admit(input.Name, s.now())
	r.host = m.ID
	res := newAdmission(r, m)
	s.mu.Unlock()
	reply(w, http.StatusCreated, res)
}

func (s *server) joinRoom(w http.ResponseWriter, req *http.Request) {
	input, ok := decodeAdmission(w, req)
	if !ok {
		return
	}
	pass := strings.TrimSpace(input.Pass)
	source := admissionSource(req)
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		reject(w, http.StatusNotFound, "房间已销毁或不存在")
		return
	}
	key := admissionKey{source: source, room: r.id}
	now := s.now()
	if wait := s.admissionLimits.passcode.retryAfter(key, now); wait > 0 {
		s.mu.Unlock()
		rejectLimitedAdmission(w, wait)
		return
	}
	if !secretEqual(pass, r.pass) {
		s.admissionLimits.passcode.record(key, now)
		s.mu.Unlock()
		reject(w, http.StatusForbidden, "房间口令错误")
		return
	}
	if len(r.members) >= maxMembers {
		s.mu.Unlock()
		reject(w, http.StatusConflict, "房间已满")
		return
	}
	m := r.admit(input.Name, s.now())
	for _, c := range r.clips {
		s.refreshAutoPurgeLocked(r, c, now)
	}
	s.publishLocked(r, false)
	res := newAdmission(r, m)
	s.mu.Unlock()
	reply(w, http.StatusCreated, res)
}

func (s *server) leave(w http.ResponseWriter, req *http.Request) {
	token, bearer := strings.CutPrefix(req.Header.Get("Authorization"), "Bearer ")
	r := s.lockRoom(req.PathValue("id"))
	if r == nil {
		reject(w, http.StatusNotFound, "房间已销毁或不存在")
		return
	}
	m := r.session(token)
	if !bearer || m == nil {
		s.mu.Unlock()
		reject(w, http.StatusUnauthorized, "会话已失效")
		return
	}
	r.remove(m)
	now := s.now()
	r.active = now
	if r.shouldDestroy(now) {
		s.destroyLocked(r)
		hasMedia := len(r.clips) > 0
		s.mu.Unlock()
		// Membership is already revoked. Slow media unlink must not delay
		// the response past the browser's leave deadline. Keep cleanup in
		// this handler and retain reservations until the final close.
		w.WriteHeader(http.StatusNoContent)
		if hasMedia {
			_ = http.NewResponseController(w).Flush()
		}
		s.cleanupStorage()
		return
	}
	for _, c := range r.clips {
		s.refreshAutoPurgeLocked(r, c, now)
	}
	s.publishLocked(r, false)
	s.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}
