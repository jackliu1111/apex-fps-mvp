package helper

import (
	"context"
	_ "embed"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackliu1111/apex-fps-mvp/site"
)

//go:embed offline-worker.mjs
var offlineScript []byte

type offlineSession struct {
	ctx        context.Context
	input      offlineInput
	report     func(string, int)
	key, token string
	started    chan struct{}
	done       chan offlineResult
	activity   chan struct{}
	mu         sync.Mutex
	finished   bool
	auto       *autoCut
}

func newOfflineSession(ctx context.Context, input offlineInput, report func(string, int)) (*offlineSession, error) {
	key, err := GenerateToken()
	if err != nil {
		return nil, err
	}
	token, err := GenerateToken()
	if err != nil {
		return nil, err
	}
	return &offlineSession{
		ctx: ctx, input: input, report: report, key: key, token: token,
		started: make(chan struct{}), done: make(chan offlineResult, 1), activity: make(chan struct{}, 1),
	}, nil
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
		if len(r.Header.Values("X-Offline-Key")) != 1 || !TokensEqual(r.Header.Get("X-Offline-Key"), j.key) || !j.input.Valid() {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		j.key = ""
		close(j.started)
		in := j.input
		writeJSON(w, http.StatusOK, map[string]any{
			"token": j.token, "watchRevision": in.WatchRevision,
			"job": map[string]any{"id": in.ID, "name": in.Name, "size": in.Size, "modTimeMs": in.ModTimeMs},
		})
	})
	mux.HandleFunc("POST /progress", j.progress)
	mux.HandleFunc("POST /result", j.result)
	if a := j.auto; a != nil {
		mux.Handle(stagingPath+"/", a.lease.session.area.workerHandler(j.input.ID, j.input.WatchRevision, a.canWrite))
		mux.HandleFunc("POST /clip", a.clip)
	}
	mux.HandleFunc("GET /local-api/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true, "authenticated": true})
	})
	mux.HandleFunc("GET /local-api/recordings/{id}/source", j.read)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if j.ctx.Err() != nil || r.Host != host || len(r.Header.Values("Origin")) > 1 || origin != "" && origin != "http://"+host {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		name := r.URL.Path
		asset := r.Method == "GET" && (name == "/" || name == "/offline-worker.mjs" || strings.HasPrefix(name, "/cut/") || strings.HasPrefix(name, "/assets/"))
		if !asset && name != "/begin" && (len(r.Header.Values("X-Helper-Token")) != 1 || !TokensEqual(r.Header.Get("X-Helper-Token"), j.token)) {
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
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || r.PathValue("id") != j.input.ID || len(query["watchRevision"]) != 1 || query.Get("watchRevision") != strconv.FormatUint(j.input.WatchRevision, 10) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	file, err := j.input.openRecording()
	if err != nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	defer file.Close()
	http.ServeContent(w, r, j.input.Name, time.UnixMilli(j.input.ModTimeMs), &recordingReader{file: file, in: j.input})
}

func (j *offlineSession) progress(w http.ResponseWriter, r *http.Request) {
	var p struct {
		Stage   string
		Percent int
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	dec.DisallowUnknownFields()
	if dec.Decode(&p) != nil || dec.Decode(new(any)) != io.EOF || p.Percent < 0 || p.Percent > 100 {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.finished {
		w.WriteHeader(http.StatusConflict)
		return
	}
	switch p.Stage {
	case "analyzing":
		j.report(p.Stage, p.Percent)
	case "failed", "pending", "recording_invalid":
		j.finished = true
		j.done <- offlineResult{Status: p.Stage}
	default:
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (j *offlineSession) result(w http.ResponseWriter, r *http.Request) {
	summary, err := parseAnalysis(http.MaxBytesReader(w, r.Body, maxAnalysisBody))
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.finished || j.ctx.Err() != nil || !j.input.Valid() {
		w.WriteHeader(http.StatusConflict)
		return
	}
	if err := saveAnalysis(j.ctx, j.input, summary); err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	j.finished = true
	automatic := j.auto.begin(summary)
	j.done <- summary.result()
	if automatic {
		writeJSON(w, http.StatusOK, map[string]bool{"automatic": true})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
