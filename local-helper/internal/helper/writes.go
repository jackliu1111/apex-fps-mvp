package helper

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const tempFilePrefix = ".apex-write-"
const tempFileSuffix = ".tmp"

// IsInternalTempName reports whether name is an in-progress helper temp file.
func IsInternalTempName(name string) bool {
	return strings.HasPrefix(name, tempFilePrefix) && strings.HasSuffix(name, tempFileSuffix)
}

// Writes and commits still require the current grant. Only cleanup follows
// the original directory across a rename, and only for this temporary file.
type writeTemp struct {
	parent   *os.Root
	file     *os.File
	fileInfo os.FileInfo
}

func createWriteTemp(path string, dir os.FileInfo, mode os.FileMode) (writeTemp, error) {
	parent, err := openVerifiedRoot(filepath.Dir(path), dir)
	if err != nil {
		return writeTemp{}, err
	}
	file, err := parent.OpenFile(filepath.Base(path), os.O_CREATE|os.O_EXCL|os.O_RDWR, mode)
	if err != nil {
		parent.Close()
		return writeTemp{}, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		parent.Close()
		return writeTemp{}, err
	}
	return writeTemp{parent: parent, file: file, fileInfo: info}, nil
}

func (t *writeTemp) removeTemp() error {
	defer t.parent.Close()
	name := filepath.Base(t.file.Name())
	info, err := t.parent.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || !os.SameFile(info, t.fileInfo) {
		return nil
	}
	return t.parent.Remove(name)
}

type writeSession struct {
	writeTemp
	mu       sync.Mutex
	id       string
	scope    string
	scopeDir string
	relPath  string
	name     string
	maxEnd   int64
	closed   bool
}

// CommitResult summarizes a committed output file.
type CommitResult struct {
	RoomUploadReady bool `json:"roomUploadReady,omitempty"`
	root            string
	info            os.FileInfo
	OK              bool   `json:"ok"`
	Scope           string `json:"scope"`
	RelPath         string `json:"relPath"`
	Name            string `json:"name"`
	Size            int64  `json:"size"`
	Token           string `json:"token"`
	ModTimeMs       int64  `json:"modTimeMs"`
}

type writeManager struct {
	scopes   *ScopeStore
	mu       sync.Mutex
	sessions map[string]*writeSession
	replace  func(src, dst string) error
}

func newWriteManager(scopes *ScopeStore, replaceFn func(src, dst string) error) *writeManager {
	if replaceFn == nil {
		replaceFn = atomicReplace
	}
	return &writeManager{
		scopes:   scopes,
		sessions: make(map[string]*writeSession),
		replace:  replaceFn,
	}
}

func randomWriteID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// Create opens a staged temp file inside scopeDir (or nested ApexLocalCut/ subdir)
// for a validated file name or relative output path.
func (m *writeManager) Create(scope, scopeDir, relOrName string) (string, string, string, error) {
	if !IsWritableScope(scope) {
		return "", "", "", errScopeReadOnly
	}
	dstPath, cleanRel, err := ValidateTargetRelForWrite(scope, scopeDir, relOrName)
	if err != nil {
		return "", "", "", err
	}
	id, err := randomWriteID()
	if err != nil {
		return "", "", "", err
	}
	tmpPath := filepath.Join(filepath.Dir(dstPath), tempFilePrefix+id+tempFileSuffix)
	dir, err := os.Lstat(filepath.Dir(tmpPath))
	if err != nil {
		return "", "", "", err
	}
	temp, err := createWriteTemp(tmpPath, dir, 0644)
	if err != nil {
		return "", "", "", err
	}
	leaf := filepath.Base(dstPath)
	s := &writeSession{
		id:        id,
		scope:     scope,
		scopeDir:  scopeDir,
		relPath:   cleanRel,
		name:      leaf,
		writeTemp: temp,
	}
	m.mu.Lock()
	m.sessions[id] = s
	m.mu.Unlock()
	return id, cleanRel, leaf, nil
}

func (m *writeManager) get(id string) (*writeSession, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[id]
	return s, ok
}

func (s *writeSession) ownsTemp() bool {
	info, err := os.Lstat(s.file.Name())
	return err == nil && info.Mode().IsRegular() && os.SameFile(info, s.fileInfo)
}

func (m *writeManager) current(s *writeSession) bool {
	root, err := m.scopes.Get(s.scope)
	return err == nil && root == s.scopeDir && s.ownsTemp()
}

// WriteChunk writes body bytes at exact offset using os.File.WriteAt.
func (m *writeManager) WriteChunk(id string, offset int64, body io.Reader) (written int64, maxEnd int64, err error) {
	if offset < 0 {
		return 0, 0, errors.New("offset must be non-negative")
	}
	s, ok := m.get(id)
	if !ok {
		return 0, 0, errWriteNotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return 0, 0, errWriteClosed
	}

	if !m.current(s) {
		return 0, 0, errScopeReadOnly
	}
	buf := make([]byte, 256*1024)
	curOffset := offset
	for {
		n, readErr := body.Read(buf)
		if n > 0 {
			wn, writeErr := s.file.WriteAt(buf[:n], curOffset)
			written += int64(wn)
			curOffset += int64(wn)
			if curOffset > s.maxEnd {
				s.maxEnd = curOffset
			}
			if writeErr != nil {
				return written, s.maxEnd, writeErr
			}
			if wn != n {
				return written, s.maxEnd, io.ErrShortWrite
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return written, s.maxEnd, readErr
		}
	}
	return written, s.maxEnd, nil
}

// Commit flushes, closes, and atomically moves the staged file into place.
func (m *writeManager) Commit(id string) (CommitResult, error) {
	m.mu.Lock()
	s, ok := m.sessions[id]
	if ok {
		delete(m.sessions, id)
	}
	m.mu.Unlock()
	if !ok {
		return CommitResult{}, errWriteNotFound
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return CommitResult{}, errWriteClosed
	}
	s.closed = true

	defer s.removeTemp()
	syncErr := s.file.Sync()
	closeErr := s.file.Close()
	if syncErr != nil {
		return CommitResult{}, syncErr
	}
	if closeErr != nil {
		return CommitResult{}, closeErr
	}

	if !m.current(s) {
		return CommitResult{}, errScopeReadOnly
	}
	dstPath, cleanRel, err := ValidateTargetRelForWrite(s.scope, s.scopeDir, s.relPath)
	if err != nil {
		return CommitResult{}, err
	}
	if err := m.replace(s.file.Name(), dstPath); err != nil {
		return CommitResult{}, err
	}
	info, err := os.Stat(dstPath)
	if err != nil {
		return CommitResult{}, err
	}
	tok := EncodeFileToken(s.name)
	if s.scope == ScopeRoomAutoCut {
		tok = EncodeRelPathToken(cleanRel)
	}
	return CommitResult{
		root:      s.scopeDir,
		info:      info,
		OK:        true,
		Scope:     s.scope,
		RelPath:   cleanRel,
		Name:      s.name,
		Size:      info.Size(),
		Token:     tok,
		ModTimeMs: info.ModTime().UnixMilli(),
	}, nil
}

// Abort closes and deletes an in-progress write session's temp file.
func (m *writeManager) Abort(id string) error {
	m.mu.Lock()
	s, ok := m.sessions[id]
	if ok {
		delete(m.sessions, id)
	}
	m.mu.Unlock()
	if !ok {
		return errWriteNotFound
	}
	return s.abort()
}

func (s *writeSession) abort() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	_ = s.file.Close()
	return s.removeTemp()
}

// CloseAll aborts all open write sessions and removes their temp files.
func (m *writeManager) CloseAll() {
	m.mu.Lock()
	sessions := make([]*writeSession, 0, len(m.sessions))
	for id, s := range m.sessions {
		sessions = append(sessions, s)
		delete(m.sessions, id)
	}
	m.mu.Unlock()
	for _, s := range sessions {
		_ = s.abort()
	}
}

// SweepStaleTemps removes leftover .apex-write-*.tmp files in dir.
func SweepStaleTemps(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() || !IsInternalTempName(entry.Name()) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, entry.Name()))
	}
}
