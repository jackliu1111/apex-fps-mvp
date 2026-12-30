package main

import (
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestScriptTypesIgnoreHostMIME(t *testing.T) {
	for _, ext := range []string{".mjs", ".js"} {
		original := mime.TypeByExtension(ext)
		if err := mime.AddExtensionType(ext, "text/plain"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := mime.AddExtensionType(ext, original); err != nil {
				t.Error(err)
			}
		})
	}
	build, err := currentBuild()
	if err != nil {
		t.Fatal(err)
	}
	handler := (&server{slot: "a"}).handler()
	for _, prefix := range []string{"", "/_web/a/" + build.web} {
		for _, name := range []string{
			"/invitation.mjs", "/room.js", "/cut/local-helper-client.mjs",
			"/cut/recording-client.mjs", "/cut/recording-delivery-status.mjs",
			"/cut/media-time.mjs", "/cut/ui-feedback.mjs",
		} {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest("GET", prefix+name, nil))
			typ, _, _ := mime.ParseMediaType(rec.Header().Get("Content-Type"))
			if rec.Code != http.StatusOK || typ != "text/javascript" {
				t.Errorf("%s%s: got %d %q, want 200 text/javascript", prefix, name, rec.Code, typ)
			}
		}
		for _, removed := range []string{
			"/cut/inference-worker.js", "/cut/browser-analysis.mjs",
			"/cut/browser-export.mjs", "/assets/vendor/mediabunny.mjs",
			"/assets/efficientsed/fmn10-tf256.onnx", "/assets/vendor/ort-wasm-simd-threaded.wasm",
		} {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest("GET", prefix+removed, nil))
			if rec.Code != http.StatusNotFound {
				t.Errorf("%s%s: got %d, want 404 after removing room cutter assets", prefix, removed, rec.Code)
			}
		}
	}
}

func TestPageAndServiceVersions(t *testing.T) {
	f := setup(t, "not-a-version")
	var version map[string]string
	for _, path := range []string{"/api/version", "/api/rooms/abcdefghijklmnop/version"} {
		resp, err := http.Get(f.url + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("expected a fresh service version for %s, got %s, %s", path, resp.Status, resp.Header.Get("Cache-Control"))
		}
		var got map[string]string
		if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
			t.Fatal(err)
		}
		if len(got) != 4 || got["protocol"] != "1" || got["slot"] != "" || got["web"] == "" || got["service"] == "" {
			t.Fatal(got)
		}
		if version != nil && (got["web"] != version["web"] || got["service"] != version["service"]) {
			t.Fatal("version probe depended on room existence")
		}
		version = got
	}
	for _, path := range []string{"/?room=abcdefghijklmnop", "/cut/local-helper-client.mjs", "/cut/recording-delivery-status.mjs"} {
		resp, err := http.Get(f.url + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != 200 || resp.Header.Get("ETag") == "" || resp.Header.Get("Cache-Control") != "no-cache" {
			t.Errorf("invalid cache policy for %s: %v %v", path, resp.Status, resp.Header)
		}
		if !strings.HasPrefix(path, "/?") {
			continue
		}
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		tag := `<meta name="review-web" content="` + version["web"] + `">`
		if !strings.Contains(string(body), tag) || strings.Contains(string(body), "__REVIEW_WEB_BUILD__") {
			t.Fatal("page stamp differs from served build")
		}
	}
}
