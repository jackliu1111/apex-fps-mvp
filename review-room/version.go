package main

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/jackliu1111/apex-fps-mvp/review-room/internal/rollout"
	"github.com/jackliu1111/apex-fps-mvp/site"
)

var releaseVersion, webVersion string

type webBuild struct {
	web, service string
	entry        []byte
	tags         map[string]string
	webFS        fs.FS
}

var currentBuild = sync.OnceValues(loadBuild)

func loadBuild() (*webBuild, error) {
	valid := regexp.MustCompile(`^[A-Za-z0-9._+-]{0,80}$`)
	if !valid.MatchString(webVersion) || webVersion == "." || webVersion == ".." || !valid.MatchString(releaseVersion) {
		return nil, fmt.Errorf("invalid web or service version")
	}
	files, err := fs.Sub(assets, "web")
	if err != nil {
		return nil, err
	}
	b := &webBuild{web: webVersion, service: releaseVersion, webFS: files, tags: map[string]string{}}
	digest := sha256.New()
	if err := b.collect(digest, "/", files); err != nil {
		return nil, err
	}
	if err := b.collect(digest, "/cut/", site.CutAssets); err != nil {
		return nil, err
	}
	if b.web == "" {
		b.web = fmt.Sprintf("%x", digest.Sum(nil)[:8])
	}
	if b.service == "" {
		name, err := os.Executable()
		if err != nil {
			return nil, err
		}
		sum, err := fileDigest(os.DirFS(filepath.Dir(name)), filepath.Base(name))
		if err != nil {
			return nil, err
		}
		b.service = fmt.Sprintf("%x", sum[:8])
	}
	entry, err := fs.ReadFile(files, "index.html")
	if err != nil {
		return nil, err
	}
	b.entry = bytes.Replace(entry, []byte("__REVIEW_WEB_BUILD__"), []byte(b.web), 1)
	return b, nil
}

func fileDigest(files fs.FS, name string) ([]byte, error) {
	f, err := files.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return nil, err
	}
	return h.Sum(nil), nil
}

func (b *webBuild) collect(digest hash.Hash, prefix string, files fs.FS) error {
	return fs.WalkDir(files, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		sum, err := fileDigest(files, name)
		if err != nil {
			return err
		}
		fmt.Fprintf(digest, "%s%s\x00%x\n", prefix, name, sum)
		tag := fmt.Sprintf(`"%x"`, sum[:16])
		b.tags[prefix+name] = tag
		if prefix == "/cut/" && strings.HasPrefix(name, "assets/") {
			b.tags["/"+name] = tag
		}
		return nil
	})
}

func (s *server) serveBuild(mux *http.ServeMux) {
	b, err := currentBuild()
	if err != nil {
		panic(err)
	}
	version := rollout.Version{Web: b.web, Service: b.service, Protocol: "1", Slot: s.slot}
	probe := func(w http.ResponseWriter, r *http.Request) { reply(w, http.StatusOK, version) }
	mux.HandleFunc("GET /api/version", probe)
	mux.HandleFunc("GET /api/rooms/{id}/version", probe)
	if s.slot != "" {
		mux.HandleFunc("GET "+rollout.StatusPath, func(w http.ResponseWriter, r *http.Request) {
			if !rollout.Loopback(r.RemoteAddr) || !rollout.Loopback(r.Host) ||
				r.Header.Get(rollout.StatusHeader) != "1" || r.Header.Get("Origin") != "" {
				http.NotFound(w, r)
				return
			}
			s.mu.Lock()
			status := rollout.Status{Version: version, State: s.slotState, Rooms: len(s.rooms), Pending: s.creating}
			s.mu.Unlock()
			reply(w, http.StatusOK, status)
		})
	}
	prefix, importMap := "", ""
	if s.slot != "" {
		prefix = rollout.WebPath + s.slot + "/" + b.web
		importMap = fmt.Sprintf(`<script type="importmap">{"imports":{"/cut/":"%s/cut/","/assets/":"%s/assets/"}}</script>`, prefix, prefix)
	}
	entry := bytes.ReplaceAll(b.entry, []byte("__REVIEW_ASSETS__"), []byte(prefix))
	entry = bytes.Replace(entry, []byte("<!--REVIEW_IMPORTMAP-->"), []byte(importMap), 1)
	stamped := sha256.Sum256(entry)
	entryTag := fmt.Sprintf(`"%x"`, stamped[:16])
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("ETag", entryTag)
		http.ServeContent(w, r, "index.html", time.Time{}, bytes.NewReader(entry))
	})
	static := http.FileServerFS(b.webFS)
	cut := http.FileServerFS(site.CutAssets)
	cutFiles := http.StripPrefix("/cut", cut)
	files := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		if tag := b.tags[path.Clean(r.URL.Path)]; tag != "" && r.URL.Path != "/index.html" {
			w.Header().Set("ETag", tag)
			switch path.Ext(r.URL.Path) {
			case ".js", ".mjs":
				w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			}
		}
		switch {
		case strings.HasPrefix(r.URL.Path, "/cut/"):
			cutFiles.ServeHTTP(w, r)
		case strings.HasPrefix(r.URL.Path, "/assets/"):
			cut.ServeHTTP(w, r)
		default:
			static.ServeHTTP(w, r)
		}
	})
	mux.Handle("GET /", files)
	if prefix != "" {
		mux.Handle("GET "+rollout.WebPath, http.StripPrefix(prefix, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if b.tags[r.URL.Path] == "" || r.URL.Path == "/index.html" {
				http.NotFound(w, r)
				return
			}
			files.ServeHTTP(w, r)
		})))
	}
}
