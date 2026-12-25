package helper

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRoomAutoCutSubdirBoundaryAndMarkerProtection(t *testing.T) {
	base := t.TempDir()
	recRoot := filepath.Join(base, "ApexRecs")
	if err := os.MkdirAll(filepath.Join(recRoot, "2026-12"), 0o755); err != nil {
		t.Fatal(err)
	}
	sourcePath := filepath.Join(recRoot, "2026-12", "raw-match.mp4")
	if err := os.WriteFile(sourcePath, []byte("RAW-SOURCE-VIDEO"), 0o644); err != nil {
		t.Fatal(err)
	}

	srv, err := NewServer(Config{
		Addr:           "127.0.0.1:18794",
		Token:          "tok-143",
		DisableConfig:  true,
		RoomAutoCutDir: recRoot,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	h := srv.Handler()

	// 1. Open creates ApexLocalCut/.apex-local-cut-v1
	rec := doReq(t, h, http.MethodPost, "/local-api/room-auto-cut/open", nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("open room-auto-cut status=%d body=%s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(recRoot, RoomAutoCutOutputDirName, RoomAutoCutMarkerName)); err != nil {
		t.Fatalf("expected marker file: %v", err)
	}

	// 2. Writing outside ApexLocalCut (or attempting to overwrite raw source) is rejected 403
	for _, badPath := range []string{"raw-match.mp4", "2026-12/raw-match.mp4", "OtherDir/clip.mp4", "ApexLocalCut/../raw-match.mp4"} {
		body, _ := json.Marshal(map[string]string{"scope": ScopeRoomAutoCut, "relPath": badPath})
		rec = doReq(t, h, http.MethodPost, "/local-api/writes", body, nil)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("path %q should be 403, got %d %s", badPath, rec.Code, rec.Body.String())
		}
	}

	// 3. Deleting raw source recording via room-auto-cut scope is rejected 403
	srcTok := EncodeRelPathToken("2026-12/raw-match.mp4")
	rec = doReq(t, h, http.MethodDelete, "/local-api/files/"+srcTok+"?scope=room-auto-cut", nil, nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("deleting source recording should be 403, got %d %s", rec.Code, rec.Body.String())
	}

	// 4. Writing nested clip inside ApexLocalCut/2026-12-25/raw-match/ succeeds and reads back cleanly
	outRel := "ApexLocalCut/2026-12-25/raw-match/clip__F01.mp4"
	createBody, _ := json.Marshal(map[string]string{"scope": ScopeRoomAutoCut, "relPath": outRel})
	rec = doReq(t, h, http.MethodPost, "/local-api/writes", createBody, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("nested write create status=%d body=%s", rec.Code, rec.Body.String())
	}
	var cr struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &cr)

	clipBytes := []byte("HEAD-BODY-CLIP-DATA")
	doReq(t, h, http.MethodPut, "/local-api/writes/"+cr.ID+"?offset=5", clipBytes[5:], nil)
	doReq(t, h, http.MethodPut, "/local-api/writes/"+cr.ID+"?offset=0", clipBytes[:5], nil)
	rec = doReq(t, h, http.MethodPost, "/local-api/writes/"+cr.ID+"/commit", nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("nested commit status=%d body=%s", rec.Code, rec.Body.String())
	}
	var cm CommitResult
	_ = json.Unmarshal(rec.Body.Bytes(), &cm)
	if cm.RelPath != outRel || cm.Token == "" {
		t.Fatalf("unexpected commit result: %+v", cm)
	}

	// Verify readback & exists check
	rec = doReq(t, h, http.MethodGet, "/local-api/files/"+cm.Token+"?scope=room-auto-cut", nil, nil)
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), clipBytes) {
		t.Fatalf("readback failed: status=%d body=%q", rec.Code, rec.Body.String())
	}
	rec = doReq(t, h, http.MethodGet, "/local-api/room-auto-cut/exists?path="+outRel, nil, nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"exists":true`) {
		t.Fatalf("exists check failed: %d %s", rec.Code, rec.Body.String())
	}

	// Verify raw source listing excludes ApexLocalCut outputs
	rec = doReq(t, h, http.MethodGet, "/local-api/files?scope=room-auto-cut", nil, nil)
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "clip__F01.mp4") || !strings.Contains(rec.Body.String(), "2026-12/raw-match.mp4") {
		t.Fatalf("unexpected room-auto-cut listing: %s", rec.Body.String())
	}

	// 5. Foreign ApexLocalCut without marker is refused with 409 foreign_output_dir
	foreignRoot := filepath.Join(base, "ForeignRoot")
	_ = os.MkdirAll(filepath.Join(foreignRoot, RoomAutoCutOutputDirName), 0o755)
	srv2, _ := NewServer(Config{Addr: "127.0.0.1:18794", Token: "tok-143", DisableConfig: true, RoomAutoCutDir: foreignRoot})
	defer srv2.Close()
	rec = doReq(t, srv2.Handler(), http.MethodPost, "/local-api/room-auto-cut/open", nil, nil)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "foreign_output_dir") {
		t.Fatalf("expected 409 foreign_output_dir, got %d %s", rec.Code, rec.Body.String())
	}
}
