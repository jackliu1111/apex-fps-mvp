package helper

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/jackliu1111/apex-fps-mvp/site"
)

//go:embed offline-worker.mjs
var offlineScript []byte

// A worker can read its one input and its own completed files, and write only
// into a fresh output folder. No room session or global helper token is exposed.
type offlineSession struct {
	ctx        context.Context
	input      offlineInput
	local      *Server
	report     func(string, int)
	key, token string
	started    chan struct{}
	done       chan offlineResult
	activity   chan struct{}
	original   os.FileInfo
	mu         sync.Mutex
	target     string
	outputs    map[string]os.FileInfo
}

// Stat an open handle so Windows captures the file ID before the user can
// replace a recording or an earlier manifest at the same path.
func offlineFileInfo(root, token string) (os.FileInfo, error) {
	path, _, info, err := ResolveScopedRelFile(root, token)
	if err != nil {
		return nil, err
	}
	f, err := openReadShared(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil || !sameOfflineFile(current, info) {
		return nil, errPathEscape
	}
	return current, nil
}

func sameOfflineFile(a, b os.FileInfo) bool {
	return a != nil && b != nil && a.Mode().IsRegular() && os.SameFile(a, b) &&
		a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

func newOfflineSession(ctx context.Context, input offlineInput, report func(string, int)) (*offlineSession, error) {
	scopes := NewScopeStore("")
	root, err := scopes.Set(ScopeRoomAutoCut, input.Root)
	if err != nil || root != input.Root {
		return nil, errors.New("录像目录已更改")
	}
	original, err := offlineFileInfo(root, input.Token)
	if err != nil || original.Size() != input.Size || original.ModTime().UnixMilli() != input.ModTimeMs {
		return nil, errors.New("原录像已更改")
	}
	key, err := GenerateToken()
	if err != nil {
		return nil, err
	}
	token, err := GenerateToken()
	if err != nil {
		return nil, err
	}
	session := &offlineSession{
		ctx: ctx, input: input, local: &Server{scopes: scopes, cutRootID: recordingDirectoryID(root)}, report: report, original: original,
		key: key, token: token, started: make(chan struct{}), done: make(chan offlineResult, 1),
		activity: make(chan struct{}, 1), outputs: make(map[string]os.FileInfo),
	}
	session.local.writes = newWriteManager(session.install)
	return session, nil
}

func (j *offlineSession) unchanged() bool {
	info, err := offlineFileInfo(j.input.Root, j.input.Token)
	return err == nil && sameOfflineFile(info, j.original)
}

func (j *offlineSession) outputInfo(dst string) (os.FileInfo, error) {
	rel, err := filepath.Rel(j.input.Root, dst)
	if err != nil || !filepath.IsLocal(rel) {
		return nil, errPathEscape
	}
	return offlineFileInfo(j.input.Root, EncodeRelPathToken(filepath.ToSlash(rel)))
}

func (j *offlineSession) install(src, dst string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.ctx.Err() != nil || !j.unchanged() {
		return errPathEscape
	}
	name := filepath.Base(dst)
	if filepath.Dir(dst) != j.target || name != "manifest.json" && !isRoomVideo(name) {
		return errOutsideOutputSubdir
	}
	if previous := j.outputs[dst]; previous != nil {
		current, err := j.outputInfo(dst)
		if name != "manifest.json" || err != nil || !sameOfflineFile(previous, current) {
			return os.ErrExist
		}
	} else if _, err := os.Lstat(dst); !os.IsNotExist(err) {
		return os.ErrExist
	}
	if err := atomicReplace(src, dst); err != nil {
		return err
	}
	info, err := j.outputInfo(dst)
	if err != nil {
		return err
	}
	j.outputs[dst] = info
	return nil
}

func (j *offlineSession) complete(count int) bool {
	manifest := filepath.Join(j.target, "manifest.json")
	if count < 1 || count != len(j.outputs)-1 || j.outputs[manifest] == nil {
		return false
	}
	for path, saved := range j.outputs {
		if current, err := j.outputInfo(path); err != nil || !sameOfflineFile(current, saved) {
			return false
		}
	}
	f, err := openReadShared(manifest)
	if err != nil {
		return false
	}
	defer f.Close()
	if info, err := f.Stat(); err != nil || !sameOfflineFile(info, j.outputs[manifest]) {
		return false
	}
	var index struct {
		Source         string
		Size, Modified int64
		Time           struct{ ID string }
		Clips          []struct {
			Name, TaskID, VerificationError string
			Bytes                           int64
			Saved                           bool
		}
	}
	if json.NewDecoder(f).Decode(&index) != nil || index.Time.ID != j.input.ID ||
		index.Source != j.input.Name || index.Size != j.input.Size || index.Modified != j.input.ModTimeMs || len(index.Clips) != count {
		return false
	}
	seen := make(map[string]bool, count)
	for _, clip := range index.Clips {
		if filepath.Base(clip.Name) != clip.Name || !isRoomVideo(clip.Name) || seen[clip.Name] ||
			clip.TaskID != j.input.ID || !clip.Saved || clip.VerificationError != "" {
			return false
		}
		info := j.outputs[filepath.Join(j.target, clip.Name)]
		if info == nil || info.Size() != clip.Bytes {
			return false
		}
		seen[clip.Name] = true
	}
	return true
}

func (j *offlineSession) handler(host string) http.Handler {
	assets := http.FileServer(http.FS(site.CutAssets))
	mux := http.NewServeMux()
	mux.Handle("GET /cut/", http.StripPrefix("/cut", assets))
	mux.Handle("GET /assets/", assets)
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		io.WriteString(w, `<!doctype html><title>Apex Local Cut</title><script type="module" src="/offline-worker.mjs"></script>`)
	})
	mux.HandleFunc("GET /offline-worker.mjs", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		w.Write(offlineScript)
	})
	mux.HandleFunc("POST /begin", func(w http.ResponseWriter, r *http.Request) {
		j.mu.Lock()
		defer j.mu.Unlock()
		if !TokensEqual(r.Header.Get("X-Offline-Key"), j.key) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		j.key = ""
		close(j.started)
		writeJSON(w, 200, map[string]any{"token": j.token, "id": j.input.ID, "completedAt": j.input.CompletedAt})
	})
	mux.HandleFunc("POST /progress", j.progress)
	mux.HandleFunc("GET /local-api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"ok": true, "authenticated": true, "scopes": j.local.scopes.StatusMap()})
	})
	mux.HandleFunc("GET /local-api/files", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"ok": true, "files": []FileEntry{j.input.FileEntry}})
	})
	mux.HandleFunc("GET /local-api/files/{token}", j.read)
	mux.HandleFunc("POST /local-api/room-auto-cut/open", j.local.handleRoomAutoCutOpen)
	mux.HandleFunc("GET /local-api/room-auto-cut/exists", j.local.handleRoomAutoCutExists)
	mux.HandleFunc("POST /local-api/writes", j.create)
	mux.HandleFunc("PUT /local-api/writes/{id}", j.local.handleWriteChunk)
	mux.HandleFunc("POST /local-api/writes/{id}/commit", j.local.handleCommitWrite)
	mux.HandleFunc("DELETE /local-api/writes/{id}", j.local.handleAbortWrite)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if j.ctx.Err() != nil || r.Host != host || (origin != "" && origin != "http://"+host) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		name := r.URL.Path
		asset := r.Method == "GET" && (name == "/" || name == "/offline-worker.mjs" || strings.HasPrefix(name, "/cut/") || strings.HasPrefix(name, "/assets/"))
		if !asset && name != "/begin" && !TokensEqual(r.Header.Get("X-Helper-Token"), j.token) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
		w.Header().Set("Cross-Origin-Embedder-Policy", "require-corp")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' blob:; worker-src 'self' blob:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		switch filepath.Ext(name) {
		case ".mjs", ".js":
			w.Header().Set("Content-Type", "text/javascript")
		case ".wasm":
			w.Header().Set("Content-Type", "application/wasm")
		}
		if !asset {
			select {
			case j.activity <- struct{}{}:
			default:
			}
		}
		mux.ServeHTTP(w, r)
	})
}

func (j *offlineSession) read(w http.ResponseWriter, r *http.Request) {
	token := r.PathValue("token")
	path, name, info, err := ResolveScopedRelFile(j.input.Root, token)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	j.mu.Lock()
	wanted := j.outputs[path]
	if token == j.input.Token {
		wanted = j.original
	}
	j.mu.Unlock()
	if !sameOfflineFile(info, wanted) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	f, err := openReadShared(path)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	defer f.Close()
	if current, err := f.Stat(); err != nil || !sameOfflineFile(current, wanted) {
		w.WriteHeader(http.StatusConflict)
		return
	}
	http.ServeContent(w, r, name, info.ModTime(), f)
}

func (j *offlineSession) create(w http.ResponseWriter, r *http.Request) {
	var req struct{ Scope, RelPath string }
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8192))
	if err != nil || json.Unmarshal(raw, &req) != nil || req.Scope != ScopeRoomAutoCut {
		w.WriteHeader(400)
		return
	}
	rel, err := ValidateRoomAutoCutOutputPath(req.RelPath)
	if err != nil {
		w.WriteHeader(400)
		return
	}
	if rel != RoomAutoCutOutputDirName+"/write-check.tmp" {
		parts := strings.Split(rel, "/")
		if len(parts) != 4 || !isRoomVideo(parts[3]) && parts[3] != "manifest.json" {
			w.WriteHeader(400)
			return
		}
		j.mu.Lock()
		target := filepath.Join(j.input.Root, filepath.FromSlash(filepath.Dir(rel)))
		if j.target == "" {
			j.report("cutting", 0)
			if j.ctx.Err() != nil || !j.unchanged() {
				j.mu.Unlock()
				w.WriteHeader(409)
				return
			}
			if _, err = os.Lstat(target); !os.IsNotExist(err) {
				j.mu.Unlock()
				w.WriteHeader(409)
				return
			}
			j.target = target
		}
		same := target == j.target
		j.mu.Unlock()
		if !same {
			w.WriteHeader(403)
			return
		}
	}
	r.Body = io.NopCloser(bytes.NewReader(raw))
	j.local.handleCreateWrite(w, r)
}

func (j *offlineSession) progress(w http.ResponseWriter, r *http.Request) {
	var p struct {
		Stage          string
		Percent, Count int
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&p) != nil {
		w.WriteHeader(400)
		return
	}
	switch p.Stage {
	case "analyzing", "cutting":
		j.report(p.Stage, p.Percent)
	case "done", "empty", "pending", "failed":
		j.mu.Lock()
		result := offlineResult{Status: "failed"}
		if j.unchanged() {
			switch {
			case p.Stage == "done" && j.complete(p.Count):
				rel, err := filepath.Rel(filepath.Join(j.input.Root, RoomAutoCutOutputDirName), j.target)
				if err == nil && filepath.IsLocal(rel) {
					result = offlineResult{Status: "done", Count: p.Count, Output: filepath.ToSlash(rel)}
				}
			case (p.Stage == "empty" || p.Stage == "pending") && len(j.outputs) == 0:
				result.Status = p.Stage
			}
		}
		j.mu.Unlock()
		select {
		case j.done <- result:
		default:
		}
	default:
		w.WriteHeader(400)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
