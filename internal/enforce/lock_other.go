//go:build !unix

package enforce

import (
	"errors"
	"os"
	"time"
)

// errReceiptsUnsupportedPlatform disables receipt trust on platforms without
// unix ownership, O_NOFOLLOW, and advisory file locking. Callers fail safe to
// git-dirty fallback rather than trusting unverified receipt files or stealing
// another writer's lock.
var errReceiptsUnsupportedPlatform = errors.New("session receipts are unsupported on this platform; falling back to git status")

func ensureReceiptDir(bool) (string, error) {
	return "", errReceiptsUnsupportedPlatform
}

func openNoFollow(string, int, os.FileMode) (*os.File, error) {
	return nil, errReceiptsUnsupportedPlatform
}

func openNonBlockNoFollow(string) (*os.File, error) {
	return nil, errReceiptsUnsupportedPlatform
}

func checkOwnedPrivate(os.FileInfo) error {
	return errReceiptsUnsupportedPlatform
}

func withReceiptLock(string, func() error) error {
	return errReceiptsUnsupportedPlatform
}

func withReceiptLockTimeout(string, time.Duration, func() error) error {
	return errReceiptsUnsupportedPlatform
}
