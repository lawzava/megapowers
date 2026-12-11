//go:build unix

package enforce

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// ensureReceiptDir returns receiptDir after checking that it is a real
// directory, not a symlink, owned by the current user, with no group or
// other permissions. With create, a missing directory is created 0700.
func ensureReceiptDir(create bool) (string, error) {
	dir := receiptDir()
	info, err := os.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) && create {
		if mkErr := os.Mkdir(dir, 0o700); mkErr != nil && !errors.Is(mkErr, fs.ErrExist) {
			return "", mkErr
		}
		info, err = os.Lstat(dir)
	}
	if err != nil {
		return "", err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("receipt directory %s is not a real directory", dir)
	}
	if err := checkOwnedPrivate(info); err != nil {
		return "", fmt.Errorf("receipt directory: %w", err)
	}
	return dir, nil
}

// openNoFollow opens path and fails when its last element is a symlink.
func openNoFollow(path string, flag int, perm os.FileMode) (*os.File, error) {
	return os.OpenFile(path, flag|syscall.O_NOFOLLOW, perm)
}

// openNonBlockNoFollow opens path read-only without following symlinks and
// without blocking on FIFOs/devices.
func openNonBlockNoFollow(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}

// checkOwnedPrivate reports an error unless info belongs to the current
// user and grants no group or other permissions.
func checkOwnedPrivate(info os.FileInfo) error {
	if perm := info.Mode().Perm(); perm&0o077 != 0 {
		return fmt.Errorf("%s: mode %v is not private", info.Name(), perm)
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return fmt.Errorf("%s: owner unknown", info.Name())
	}
	if int(st.Uid) != os.Getuid() {
		return fmt.Errorf("%s: owned by uid %d, not %d", info.Name(), st.Uid, os.Getuid())
	}
	return nil
}

// withReceiptLock serializes read-modify-write cycles on one receipt with
// an OS advisory lock. The kernel releases the lock when a hook process
// dies, so no stale-lock breaking is needed. When the lock is not acquired
// within the timeout, fn does not run and an error is returned.
func withReceiptLock(path string, fn func() error) error {
	return withReceiptLockTimeout(path, 5*time.Second, fn)
}

func withReceiptLockTimeout(path string, timeout time.Duration, fn func() error) error {
	const interval = 10 * time.Millisecond
	lockPath := filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+".lock")
	f, err := openNoFollow(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return fmt.Errorf("open lock: %w", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return fmt.Errorf("stat lock: %w", err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("lock %s is not a regular file", lockPath)
	}
	if err := checkOwnedPrivate(info); err != nil {
		return fmt.Errorf("lock: %w", err)
	}
	deadline := time.Now().Add(timeout)
	for {
		err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			break
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN) && !errors.Is(err, syscall.EINTR) {
			return fmt.Errorf("lock %s: %w", lockPath, err)
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("lock %s: timed out after %v", lockPath, timeout)
		}
		time.Sleep(interval)
	}
	defer syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return fn()
}
