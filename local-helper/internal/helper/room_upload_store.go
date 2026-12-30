package helper

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	uploadPrivatePrefix = ".apex-room-upload-"
	maxQueueRecord      = 32 << 10
)

type uploadStore struct {
	dir     string
	dirInfo os.FileInfo
	lock    *os.File
	replace func(string, string) error
}

func openUploadStore(config string, replace func(string, string) error) (*uploadStore, error) {
	if config == "" {
		return nil, errScopeUnset
	}
	dir, err := filepath.Abs(config + ".room-uploads")
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !privateUploadMode(info) {
		return nil, os.ErrPermission
	}
	lock, err := lockUploadStore(filepath.Join(dir, uploadPrivatePrefix+"lock"))
	if err != nil {
		return nil, err
	}
	if replace == nil {
		replace = atomicReplace
	}
	return &uploadStore{dir: dir, dirInfo: info, lock: lock, replace: replace}, nil
}

func (s *uploadStore) path(id string) string {
	return filepath.Join(s.dir, uploadPrivatePrefix+id+".job")
}

func (s *uploadStore) available() bool {
	info, err := os.Lstat(s.dir)
	return err == nil && info.IsDir() && privateUploadMode(info) && os.SameFile(info, s.dirInfo)
}

func (s *uploadStore) discard(id string) {
	if s.available() {
		_ = os.Remove(s.path(id))
	}
}

func (s *uploadStore) save(rec uploadRecord) error {
	if !s.available() {
		return os.ErrPermission
	}
	raw, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	raw, err = protectUpload(raw)
	if err != nil {
		return err
	}
	if len(raw) > maxQueueRecord {
		return os.ErrInvalid
	}
	tmp, err := os.CreateTemp(s.dir, uploadPrivatePrefix+"*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.Write(raw); err == nil {
		err = tmp.Sync()
	}
	closeErr := tmp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = s.replace(tmp.Name(), s.path(rec.ID)); err != nil {
		return err
	}
	return syncUploadDir(s.dir)
}

func (s *uploadStore) load() ([]uploadRecord, error) {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return nil, err
	}
	var records []uploadRecord
	var oldReceipts []string
	resuming := false
	for _, e := range entries {
		name := e.Name()
		if !strings.HasPrefix(name, uploadPrivatePrefix) {
			continue
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() || !privateUploadMode(info) {
			continue
		}
		path := filepath.Join(s.dir, name)
		age := time.Since(info.ModTime())
		switch filepath.Ext(name) {
		case ".receipt":
			if age > 24*time.Hour && uploadFingerprintPattern.MatchString(strings.TrimSuffix(strings.TrimPrefix(name, uploadPrivatePrefix), ".receipt")) {
				oldReceipts = append(oldReceipts, path)
			}
			continue
		case ".tmp":
			_ = os.Remove(path)
			continue
		case ".job":
		default:
			continue
		}
		if info.Size() > maxQueueRecord {
			continue
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		raw, err = unprotectUpload(raw)
		var rec uploadRecord
		if err != nil || json.Unmarshal(raw, &rec) != nil || !rec.valid() || s.path(rec.ID) != path {
			continue
		}
		if rec.State.terminal() && age > 24*time.Hour {
			_ = os.Remove(path)
			continue
		}
		records = append(records, rec)
		resuming = resuming || !rec.State.terminal()
	}
	if !resuming {
		for _, file := range oldReceipts {
			_ = os.Remove(file)
		}
	}
	return records, nil
}

func (s *uploadStore) receipt(root, origin, token string, f *os.File, info os.FileInfo) string {
	identity := uploadFileID(f, info)
	if identity == "" {
		return ""
	}
	key := fmt.Sprintf("%s\x00%s\x00%s\x00%s\x00%d\x00%d", root, origin, token, identity, info.Size(), info.ModTime().UnixNano())
	digest := sha256.Sum256([]byte(key))
	return filepath.Join(s.dir, uploadPrivatePrefix+hex.EncodeToString(digest[:])+".receipt")
}

func (q *uploadQueue) authorizedRoot(root string) bool {
	current, err := q.scopes.Get(ScopeRoomAutoCut)
	if err != nil || current != root || !q.store.available() {
		return false
	}
	canonical, err := ResolveDirectory(root)
	if err != nil || root != canonical {
		return false
	}
	marker, err := os.Lstat(filepath.Join(root, RoomAutoCutOutputDirName, RoomAutoCutMarkerName))
	return err == nil && marker.Mode().IsRegular()
}

func (q *uploadQueue) markCommit(origin string, res CommitResult) bool {
	if !validUploadOrigin(origin, nil) || res.Size <= 0 || res.Size > maxUploadSize || !q.authorizedRoot(res.root) {
		return false
	}
	f, err := os.OpenInRoot(res.root, filepath.FromSlash(res.RelPath))
	if err != nil {
		return false
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !os.SameFile(res.info, info) || !info.Mode().IsRegular() {
		return false
	}
	proof, err := os.OpenFile(q.store.receipt(res.root, origin, res.Token, f, info), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return false
	}
	return proof.Close() == nil
}

func (q *uploadQueue) openFile(rec uploadRecord) (*os.File, error) {
	root := rec.Root
	if !q.authorizedRoot(root) {
		return nil, errScopeUnset
	}
	_, name, info, err := ResolveScopedRelFile(root, rec.FileToken)
	if err != nil || name != rec.Name || info.Size() != rec.Size {
		return nil, errInvalidName
	}
	rel, err := DecodeRelPathToken(rec.FileToken)
	if err != nil {
		return nil, err
	}
	f, err := os.OpenInRoot(root, filepath.FromSlash(rel))
	if err != nil {
		return nil, err
	}
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) || info.Size() != opened.Size() || !info.ModTime().Equal(opened.ModTime()) {
		f.Close()
		return nil, errInvalidName
	}
	proof, err := os.Lstat(q.store.receipt(root, rec.Origin, rec.FileToken, f, opened))
	if err != nil || !proof.Mode().IsRegular() || !privateUploadMode(proof) {
		f.Close()
		return nil, errInvalidName
	}
	return f, nil
}
