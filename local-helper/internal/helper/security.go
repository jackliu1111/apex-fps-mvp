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
	"https://www.fpslocalcut.top",
	"https://review.fpslocalcut.top",
	"https://www.fpslocalcut.top:8443",
}

// AllowedOrigin returns true when origin is an exact allowlisted public origin
// or a loopback origin (127.0.0.1 / localhost) over http or https.
func AllowedOrigin(origin string, extra []string) bool {
	if origin == "" || strings.TrimSpace(origin) != origin {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return false
	}
	if u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	normalized := scheme + "://" + strings.ToLower(u.Host)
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
	host := strings.ToLower(u.Hostname())
	if host != "127.0.0.1" && host != "localhost" {
		return false
	}
	if port := u.Port(); port != "" {
		for i := 0; i < len(port); i++ {
			if port[i] < '0' || port[i] > '9' {
				return false
			}
		}
	}
	return true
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
