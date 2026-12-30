package helper

import (
	"errors"
	"net/http"
	"os"
)

var (
	errFolderOverlap       = errors.New("请将录像监听目录与输出目录、缓存目录分开选择")
	errInvalidScope        = errors.New("invalid directory scope")
	errRoomFolderChanged   = errors.New("录像目录已更改，请刷新复盘页并重新确认目录")
	errRoomFolderPrivate   = errors.New("该目录正在用于本机剪辑，请先在桌面助手中停止")
	errScopeUnset          = errors.New("directory scope is not configured")
	errScopeReadOnly       = errors.New("directory scope is read-only")
	errForeignOutputDir    = errors.New("ApexLocalCut directory exists without managed marker")
	errOutsideOutputSubdir = errors.New("writes in room-auto-cut scope must stay inside ApexLocalCut")
	errInvalidDir          = errors.New("path is not a valid directory")
	errInvalidName         = errors.New("invalid file name")
	errPathEscape          = errors.New("path escapes configured directory")
	errNotRegular          = errors.New("not a regular file")
	errLocked              = errors.New("file is locked by another process")
	errWriteNotFound       = errors.New("write session not found")
	errWriteClosed         = errors.New("write session already closed")
	errPickerCancelled     = errors.New("directory picker cancelled")
	errInvalidCacheID      = errors.New("invalid room or clip identifier")
	errInvalidChunk        = errors.New("invalid cache chunk index or payload size")
	errCacheQuota          = errors.New("room cache capacity exceeded")
	errCacheNotComplete    = errors.New("cached clip is not yet complete")
)

type apiError struct {
	OK          bool   `json:"ok"`
	Code        string `json:"code"`
	Error       string `json:"error"`
	WriteClosed bool   `json:"writeClosed,omitempty"`
}

// writeMappedError translates internal/OS errors into sanitized HTTP responses
// that never expose local absolute filesystem paths.
func writeMappedError(w http.ResponseWriter, err error) {
	status, code, msg := mapError(err)
	writeJSON(w, status, apiError{OK: false, Code: code, Error: msg})
}

func mapError(err error) (int, string, string) {
	switch {
	case errors.Is(err, errFolderOverlap):
		return http.StatusConflict, "directory_overlap", err.Error()
	case errors.Is(err, errRoomFolderChanged):
		return http.StatusConflict, "room_folder_changed", err.Error()
	case errors.Is(err, errRoomFolderPrivate):
		return http.StatusConflict, "offline_watching", err.Error()
	case err == nil:
		return http.StatusOK, "", ""
	case errors.Is(err, errInvalidScope):
		return http.StatusBadRequest, "invalid_scope", "unsupported directory scope"
	case errors.Is(err, errInvalidDir):
		return http.StatusBadRequest, "invalid_directory", "selected path is not a valid directory"
	case errors.Is(err, errScopeUnset):
		return http.StatusConflict, "scope_not_configured", "directory scope is not configured"
	case errors.Is(err, errScopeReadOnly):
		return http.StatusForbidden, "scope_read_only", "this directory scope is read-only"
	case errors.Is(err, errOutsideOutputSubdir):
		return http.StatusForbidden, "outside_output_subdir", "writes in room-auto-cut scope are restricted to ApexLocalCut"
	case errors.Is(err, errForeignOutputDir):
		return http.StatusConflict, "foreign_output_dir", "ApexLocalCut already exists and is not managed by Apex Local Cut"
	case errors.Is(err, errInvalidName), errors.Is(err, errPathEscape), errors.Is(err, errNotRegular):
		return http.StatusForbidden, "invalid_file_name", "file name or path is not allowed"
	case errors.Is(err, errWriteNotFound):
		return http.StatusNotFound, "write_not_found", "write session not found"
	case errors.Is(err, errWriteClosed):
		return http.StatusConflict, "write_closed", "write session is already closed"
	case errors.Is(err, errInvalidCacheID):
		return http.StatusBadRequest, "invalid_cache_id", "invalid room or clip identifier"
	case errors.Is(err, errInvalidChunk):
		return http.StatusBadRequest, "invalid_chunk", "invalid cache chunk index or size"
	case errors.Is(err, errCacheQuota):
		return http.StatusInsufficientStorage, "cache_quota_exceeded", "room cache capacity limit exceeded"
	case errors.Is(err, errCacheNotComplete):
		return http.StatusConflict, "cache_not_complete", "cached clip is not yet complete"
	case errors.Is(err, errLocked), isLockErrno(err):
		return http.StatusLocked, "file_locked", "target file is currently locked by another process"
	case errors.Is(err, os.ErrPermission), isAccessDeniedErrno(err):
		return http.StatusForbidden, "dir_not_writable", "directory or file cannot be accessed or written"
	case errors.Is(err, os.ErrNotExist):
		return http.StatusNotFound, "not_found", "file or directory not found"
	default:
		return http.StatusInternalServerError, "io_error", "local file operation failed"
	}
}

func deliveryReason(err error) string {
	switch {
	case errors.Is(err, errStageMissing):
		return errStageMissing.Error()
	case errors.Is(err, errStageUnavailable):
		return errStageUnavailable.Error()
	case errors.Is(err, errUploadGone):
		return uploadExpired
	case errors.Is(err, errUploadQuota):
		return uploadRoomFull
	case errors.Is(err, errUploadOffline), errors.Is(err, errUploadWaiting):
		return "暂时无法连接复盘房，请稍后重试"
	default:
		return uploadRejected
	}
}

func mapDeliveryError(err error) (int, string, string) {
	switch {
	case errors.Is(err, errStageMissing):
		return http.StatusNotFound, "artifact_missing", errStageMissing.Error()
	case errors.Is(err, errStageUnavailable):
		return http.StatusGone, "recording_unavailable", errStageUnavailable.Error()
	case errors.Is(err, errStageBusy):
		return http.StatusConflict, "busy", errStageBusy.Error()
	case errors.Is(err, errStageIncomplete):
		return http.StatusUnprocessableEntity, "incomplete", errStageIncomplete.Error()
	case errors.Is(err, os.ErrExist):
		return http.StatusConflict, "file_exists", "同名成片已存在，请重新选择输出目录"
	case errors.Is(err, errBindingChanged):
		return http.StatusConflict, "binding_changed", errBindingChanged.Error()
	case errors.Is(err, errBindingWatch):
		return http.StatusConflict, "watch_required", errBindingWatch.Error()
	case errors.Is(err, errUploadGone):
		return http.StatusGone, "room_expired", uploadExpired
	case errors.Is(err, errUploadQuota):
		return http.StatusInsufficientStorage, "room_quota", uploadRoomFull
	case errors.Is(err, errUploadRejected):
		return http.StatusBadRequest, "invalid_delivery", uploadRejected
	case errors.Is(err, errUploadWaiting), errors.Is(err, errUploadOffline):
		return http.StatusServiceUnavailable, "room_unavailable", deliveryReason(err)
	default:
		return mapError(err)
	}
}
