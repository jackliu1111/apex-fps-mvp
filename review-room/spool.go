package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const spoolSignature = "apex-local-cut/review-room-spool/v1\n"

// The lock lives outside rooms so a restart can reclaim a crashed instance's
// files without unlocking or ever traversing other contents of the temp root.
func openRoomSpool(parent string) (string, func(), error) {
	spool := filepath.Join(parent, fmt.Sprintf("apex-review-room-%d", os.Getuid()))
	if err := os.Mkdir(spool, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", nil, err
	}
	info, err := os.Lstat(spool)
	if err != nil {
		return "", nil, err
	}
	if !info.IsDir() || !privateSpool(info) {
		return "", nil, fmt.Errorf("room spool must be a private directory owned by this user: %s", spool)
	}

	const lockName = "owner.lock"
	lockPath := filepath.Join(spool, lockName)
	if info, err := os.Lstat(lockPath); err == nil && !info.Mode().IsRegular() {
		return "", nil, fmt.Errorf("room spool owner marker must be a regular file: %s", lockPath)
	}
	lock, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return "", nil, err
	}
	ready := false
	defer func() {
		if !ready {
			lock.Close()
		}
	}()
	if err := lockSpool(lock); err != nil {
		return "", nil, fmt.Errorf("cannot lock room spool %s: %w", spool, err)
	}
	marker, err := io.ReadAll(io.LimitReader(lock, int64(len(spoolSignature)+1)))
	if err != nil {
		return "", nil, err
	}
	if len(marker) == 0 {
		entries, err := os.ReadDir(spool)
		if err != nil {
			return "", nil, err
		}
		if len(entries) != 1 || entries[0].Name() != lockName {
			return "", nil, fmt.Errorf("cannot adopt populated directory as a room spool: %s", spool)
		}
		if _, err := lock.WriteString(spoolSignature); err != nil {
			return "", nil, err
		}
		if err := lock.Sync(); err != nil {
			return "", nil, err
		}
	} else if string(marker) != spoolSignature {
		return "", nil, fmt.Errorf("unrecognized room spool owner marker: %s", lockPath)
	}

	root := filepath.Join(spool, "rooms")
	if err := os.RemoveAll(root); err != nil {
		return "", nil, fmt.Errorf("clear previous room spool: %w", err)
	}
	if err := os.Mkdir(root, 0700); err != nil {
		return "", nil, err
	}
	ready = true
	return root, func() {
		os.RemoveAll(root)
		lock.Close()
	}, nil
}
