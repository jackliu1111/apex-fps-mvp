package helper

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// DefaultAllowedOrigins lists the public web origins permitted to call the local helper.
var DefaultAllowedOrigins = []string{
	"https://112.126.89.38",
	"https://www.fpslocalcut.top",
	"https://review.fpslocalcut.top",
	"https://www.fpslocalcut.top:8443",
}

func normalizeOrigin(origin string) (normalized, host string, ok bool) {
	if origin == "" || strings.TrimSpace(origin) != origin {
		return "", "", false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", "", false
	}
	if u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	if port := u.Port(); port != "" {
		for i := 0; i < len(port); i++ {
			if port[i] < '0' || port[i] > '9' {
				return "", "", false
			}
		}
	}
	return scheme + "://" + strings.ToLower(u.Host), strings.ToLower(u.Hostname()), true
}

func extractURLOrigin(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" || u.User != nil || u.Opaque != "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	return scheme + "://" + strings.ToLower(u.Host)
}

func allowedOrigin(origin string, extra []string, allowAnyLoopback bool) bool {
	normalized, host, ok := normalizeOrigin(origin)
	if !ok {
		return false
	}
	for _, allowed := range DefaultAllowedOrigins {
		if normalized == strings.ToLower(allowed) {
			return true
		}
	}
	for _, allowed := range extra {
		if normalized == strings.ToLower(strings.TrimSpace(allowed)) {
			return true
		}
	}
	if !allowAnyLoopback {
		return false
	}
	return host == "127.0.0.1" || host == "localhost"
}

// AllowedOrigin returns true when origin is an exact allowlisted public origin
// or a loopback origin (127.0.0.1 / localhost) over http or https.
func AllowedOrigin(origin string, extra []string) bool {
	return allowedOrigin(origin, extra, true)
}

func validUploadOrigin(origin string, extra []string) bool {
	if !AllowedOrigin(origin, extra) || origin != strings.ToLower(origin) {
		return false
	}
	u, err := url.Parse(origin)
	return err == nil && origin == u.Scheme+"://"+u.Host && !strings.HasSuffix(origin, ":")
}

// AllowedHost verifies that the HTTP Host header matches the bound loopback address
// (127.0.0.1:<port> or localhost:<port>) to block DNS rebinding attacks.
func AllowedHost(hostHeader, listenAddr string) bool {
	if hostHeader == "" || listenAddr == "" {
		return false
	}
	_, listenPort, err := net.SplitHostPort(listenAddr)
	if err != nil || listenPort == "" {
		return false
	}
	reqHost, reqPort, err := net.SplitHostPort(strings.ToLower(strings.TrimSpace(hostHeader)))
	if err != nil {
		return false
	}
	if reqPort != listenPort {
		return false
	}
	return reqHost == "127.0.0.1" || reqHost == "localhost"
}

// ValidateLoopbackListenAddr ensures the server only binds to IPv4 loopback.
func ValidateLoopbackListenAddr(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("invalid listen address %q: %w", addr, err)
	}
	if host != "127.0.0.1" {
		return fmt.Errorf("local helper must bind only to 127.0.0.1, got %q", host)
	}
	return nil
}

// GenerateToken produces a 256-bit cryptographically random URL-safe session token.
func GenerateToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// TokensEqual compares two session tokens in constant time.
func TokensEqual(provided, expected string) bool {
	if provided == "" || expected == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

var windowsReservedNames = map[string]struct{}{
	"CON": {}, "PRN": {}, "AUX": {}, "NUL": {},
	"COM1": {}, "COM2": {}, "COM3": {}, "COM4": {}, "COM5": {}, "COM6": {}, "COM7": {}, "COM8": {}, "COM9": {},
	"LPT1": {}, "LPT2": {}, "LPT3": {}, "LPT4": {}, "LPT5": {}, "LPT6": {}, "LPT7": {}, "LPT8": {}, "LPT9": {},
}

// ValidateFileName rejects path traversal, separators, control characters,
// trailing dots/spaces, and Windows reserved device names.
func ValidateFileName(name string) error {
	if strings.HasPrefix(strings.ToLower(name), uploadPrivatePrefix) {
		return errInvalidName
	}
	if name == "" || name == "." || name == ".." {
		return errors.New("file name is empty or relative")
	}
	if len(name) > 255 {
		return errors.New("file name is too long")
	}
	if strings.ContainsAny(name, `/\<>:"|?*`) {
		return errors.New("file name contains forbidden characters")
	}
	for i := 0; i < len(name); i++ {
		if name[i] < 0x20 || name[i] == 0x7f {
			return errors.New("file name contains control characters")
		}
	}
	if strings.HasSuffix(name, ".") || strings.HasSuffix(name, " ") {
		return errors.New("file name cannot end with a dot or space")
	}
	if path.Clean(name) != name {
		return errors.New("file name must be a single path segment")
	}
	base := name
	if dot := strings.IndexByte(base, '.'); dot >= 0 {
		base = base[:dot]
	}
	if _, reserved := windowsReservedNames[strings.ToUpper(base)]; reserved {
		return errInvalidName
	}
	return nil
}

// EncodeFileToken encodes a validated file name as a URL-safe opaque token.
func EncodeFileToken(name string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(name))
}

// DecodeFileToken decodes and validates a single-segment file token.
func DecodeFileToken(token string) (string, error) {
	if token == "" {
		return "", errInvalidName
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return "", errInvalidName
	}
	name := string(raw)
	if err := ValidateFileName(name); err != nil {
		return "", errInvalidName
	}
	return name, nil
}

// ValidateRelPath validates a forward-slash relative path inside a watch directory,
// checking every segment for traversal, hidden names, and Windows reserved names.
func ValidateRelPath(rel string) (string, error) {
	if rel == "" {
		return "", errInvalidName
	}
	norm := strings.ReplaceAll(rel, `\`, "/")
	if strings.HasPrefix(norm, "/") || strings.HasSuffix(norm, "/") {
		return "", errInvalidName
	}
	parts := strings.Split(norm, "/")
	if len(parts) == 0 || len(parts) > 8 {
		return "", errInvalidName
	}
	for _, seg := range parts {
		if seg == "" || strings.HasPrefix(seg, ".") {
			return "", errInvalidName
		}
		if err := ValidateFileName(seg); err != nil {
			return "", errInvalidName
		}
	}
	return strings.Join(parts, "/"), nil
}

const (
	RoomAutoCutOutputDirName = "ApexLocalCut"
	RoomAutoCutMarkerName    = ".apex-local-cut-v1"
)

// ValidateRoomAutoCutOutputPath requires a relative path strictly inside ApexLocalCut/
// with at least 2 path segments (e.g. ApexLocalCut/2026-12-25/match/clip.mp4).
func ValidateRoomAutoCutOutputPath(rel string) (string, error) {
	if rel == "" {
		return "", errInvalidName
	}
	norm := strings.ReplaceAll(rel, `\`, "/")
	if strings.HasPrefix(norm, "/") || strings.HasSuffix(norm, "/") {
		return "", errInvalidName
	}
	parts := strings.Split(norm, "/")
	if len(parts) < 2 || len(parts) > 8 {
		return "", errOutsideOutputSubdir
	}
	if parts[0] != RoomAutoCutOutputDirName {
		return "", errOutsideOutputSubdir
	}
	for i := 1; i < len(parts); i++ {
		seg := parts[i]
		if seg == "" || strings.HasPrefix(seg, ".") {
			return "", errInvalidName
		}
		if err := ValidateFileName(seg); err != nil {
			return "", errInvalidName
		}
	}
	if IsInternalTempName(parts[len(parts)-1]) {
		return "", errInvalidName
	}
	return strings.Join(parts, "/"), nil
}

// EnsureRoomAutoCutOutputDir validates the recording root and ensures ApexLocalCut/.apex-local-cut-v1 exists.
func EnsureRoomAutoCutOutputDir(scopeDir string) (string, error) {
	canonicalDir, err := ResolveDirectory(scopeDir)
	if err != nil {
		return "", err
	}
	base := strings.ToLower(filepath.Base(canonicalDir))
	switch base {
	case "_recording", "_recording_obs", "apexlocalcut", "highlights":
		return "", errInvalidDir
	}
	outDir := filepath.Join(canonicalDir, RoomAutoCutOutputDirName)
	markerPath := filepath.Join(outDir, RoomAutoCutMarkerName)
	if linfo, err := os.Lstat(outDir); err == nil {
		if linfo.Mode()&os.ModeSymlink != 0 {
			return "", errPathEscape
		}
		if !linfo.IsDir() {
			return "", errForeignOutputDir
		}
		if _, merr := os.Lstat(markerPath); merr != nil {
			return "", errForeignOutputDir
		}
		return outDir, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if err := os.Mkdir(outDir, 0o755); err != nil {
		return "", err
	}
	f, err := os.OpenFile(markerPath, os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return "", err
	}
	_ = f.Close()
	return outDir, nil
}

// ValidateTargetRelForWrite validates a nested write target inside scopeDir.
// For room-auto-cut, writes are strictly restricted inside ApexLocalCut/ and missing
// subdirectories inside ApexLocalCut/ are created safely without following symlinks.
func ValidateTargetRelForWrite(scope, scopeDir, rel string) (string, string, error) {
	if scope == ScopeExport {
		dst, err := ValidateTargetForWrite(scopeDir, rel)
		return dst, rel, err
	}
	if scope != ScopeRoomAutoCut {
		return "", "", errScopeReadOnly
	}
	cleanRel, err := ValidateRoomAutoCutOutputPath(rel)
	if err != nil {
		return "", "", err
	}
	canonicalDir, err := ResolveDirectory(scopeDir)
	if err != nil {
		return "", "", err
	}
	if _, err := EnsureRoomAutoCutOutputDir(canonicalDir); err != nil {
		return "", "", err
	}
	parts := strings.Split(cleanRel, "/")
	cur := canonicalDir
	for i := 0; i < len(parts)-1; i++ {
		cur = filepath.Join(cur, parts[i])
		if linfo, err := os.Lstat(cur); err == nil {
			if linfo.Mode()&os.ModeSymlink != 0 {
				return "", "", errPathEscape
			}
			if !linfo.IsDir() {
				return "", "", errNotRegular
			}
		} else if errors.Is(err, os.ErrNotExist) {
			if err := os.Mkdir(cur, 0o755); err != nil {
				return "", "", err
			}
		} else {
			return "", "", err
		}
	}
	dst := filepath.Join(cur, parts[len(parts)-1])
	if !isWithinDir(canonicalDir, dst) {
		return "", "", errPathEscape
	}
	if linfo, err := os.Lstat(dst); err == nil {
		if linfo.Mode()&os.ModeSymlink != 0 {
			return "", "", errPathEscape
		}
		if linfo.IsDir() {
			return "", "", errNotRegular
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", "", err
	}
	return dst, cleanRel, nil
}

// EncodeRelPathToken encodes a validated relative path as a URL-safe token.
func EncodeRelPathToken(rel string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(rel))
}

// DecodeRelPathToken decodes and validates a relative-path file token.
func DecodeRelPathToken(token string) (string, error) {
	if token == "" {
		return "", errInvalidName
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return "", errInvalidName
	}
	return ValidateRelPath(string(raw))
}

// ResolveScopedRelFile validates a relative-path token and verifies that no intermediate
// directory or leaf file is a symlink/junction escaping canonical scopeDir.
func ResolveScopedRelFile(scopeDir, token string) (string, string, os.FileInfo, error) {
	if scopeDir == "" {
		return "", "", nil, errScopeUnset
	}
	rel, err := DecodeRelPathToken(token)
	if err != nil {
		return "", "", nil, err
	}
	parts := strings.Split(rel, "/")
	leaf := parts[len(parts)-1]
	if IsInternalTempName(leaf) {
		return "", "", nil, errInvalidName
	}
	canonicalDir, err := ResolveDirectory(scopeDir)
	if err != nil {
		return "", "", nil, err
	}
	cur := canonicalDir
	for _, seg := range parts {
		cur = filepath.Join(cur, seg)
		linfo, err := os.Lstat(cur)
		if err != nil {
			return "", "", nil, err
		}
		if linfo.Mode()&os.ModeSymlink != 0 {
			return "", "", nil, errPathEscape
		}
	}
	resolved, err := filepath.EvalSymlinks(cur)
	if err != nil {
		return "", "", nil, err
	}
	if !isWithinDir(canonicalDir, resolved) {
		return "", "", nil, errPathEscape
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", "", nil, err
	}
	if !info.Mode().IsRegular() {
		return "", "", nil, errNotRegular
	}
	return resolved, leaf, info, nil
}

func isWithinDir(root, candidate string) bool {
	rel, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}
	if rel == "." || rel == ".." {
		return false
	}
	return !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// ValidateTargetForWrite verifies that name resolves directly inside canonical scopeDir
// and does not traverse or follow a symlink outside scopeDir.
func ValidateTargetForWrite(scopeDir, name string) (string, error) {
	if scopeDir == "" {
		return "", errScopeUnset
	}
	if err := ValidateFileName(name); err != nil {
		return "", errInvalidName
	}
	if IsInternalTempName(name) {
		return "", errInvalidName
	}
	canonicalDir, err := ResolveDirectory(scopeDir)
	if err != nil {
		return "", err
	}
	dst := filepath.Join(canonicalDir, name)
	if !isWithinDir(canonicalDir, dst) {
		return "", errPathEscape
	}
	if linfo, err := os.Lstat(dst); err == nil {
		if linfo.Mode()&os.ModeSymlink != 0 {
			return "", errPathEscape
		}
		if linfo.IsDir() {
			return "", errNotRegular
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	return dst, nil
}

// ResolveScopedFile validates a token and ensures the existing target is a regular file
// strictly inside canonical scopeDir (blocking symlink escape).
func ResolveScopedFile(scopeDir, token string) (string, string, os.FileInfo, error) {
	if scopeDir == "" {
		return "", "", nil, errScopeUnset
	}
	name, err := DecodeFileToken(token)
	if err != nil {
		return "", "", nil, err
	}
	if IsInternalTempName(name) {
		return "", "", nil, errInvalidName
	}
	canonicalDir, err := ResolveDirectory(scopeDir)
	if err != nil {
		return "", "", nil, err
	}
	candidate := filepath.Join(canonicalDir, name)
	linfo, err := os.Lstat(candidate)
	if err != nil {
		return "", "", nil, err
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		return "", "", nil, errPathEscape
	}
	resolved, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		return "", "", nil, err
	}
	if !isWithinDir(canonicalDir, resolved) {
		return "", "", nil, errPathEscape
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", "", nil, err
	}
	if !info.Mode().IsRegular() {
		return "", "", nil, errNotRegular
	}
	return resolved, name, info, nil
}

func openVerifiedRoot(dir string, expected os.FileInfo) (*os.Root, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	if info, err := root.Stat("."); err != nil || !os.SameFile(info, expected) {
		root.Close()
		return nil, errInvalidDir
	}
	return root, nil
}
