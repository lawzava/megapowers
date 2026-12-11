package enforce

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Session baseline: the code files that were already dirty when the session
// started, with a content fingerprint each. Comparing later git state with
// the last observed fingerprints finds code written by shell commands and
// changes to files that were dirty before the session.

const maxFingerprintBytes = 16 << 20

var errNoBaseline = errors.New("session baseline not captured")

// gitStatusCodePaths lists dirty and untracked code files relative to the
// repository root. It fails when git status fails.
func gitStatusCodePaths(cwd string) ([]string, error) {
	if strings.TrimSpace(cwd) == "" {
		return nil, errors.New("no working directory")
	}
	out, err := exec.Command("git", "-C", cwd, "status", "--porcelain=v1", "-uall", "-z").Output()
	if err != nil {
		return nil, fmt.Errorf("git status: %w", err)
	}
	records := bytes.Split(out, []byte{0})
	var files []string
	for i := 0; i < len(records); i++ {
		rec := string(records[i])
		if len(rec) < 4 {
			continue
		}
		xy := rec[:2]
		path := rec[3:]
		if xy[0] == 'R' || xy[0] == 'C' || xy[1] == 'R' || xy[1] == 'C' {
			// In -z mode, the next NUL-delimited record holds the original path.
			i++
		}
		if isCodeFile(path) {
			files = append(files, path)
		}
	}
	return files, nil
}

// dirtyCodeFingerprints maps each dirty code file, relative to the
// repository root, to a fingerprint of its current content.
func dirtyCodeFingerprints(cwd string) (map[string]string, error) {
	files, err := gitStatusCodePaths(cwd)
	if err != nil {
		return nil, err
	}
	top, err := exec.Command("git", "-C", cwd, "rev-parse", "--show-toplevel").Output()
	if err != nil {
		return nil, fmt.Errorf("git rev-parse: %w", err)
	}
	root := strings.TrimSpace(string(top))
	out := make(map[string]string, len(files))
	for _, f := range files {
		out[f] = fileFingerprint(filepath.Join(root, filepath.FromSlash(f)))
	}
	return out, nil
}

func fileFingerprint(path string) string {
	info, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return "deleted"
	}
	if err != nil {
		return "error:" + err.Error()
	}
	if info.Mode()&os.ModeSymlink != 0 {
		target, _ := os.Readlink(path)
		return "symlink:" + target
	}
	if !info.Mode().IsRegular() {
		return "mode:" + info.Mode().String()
	}
	f, err := os.Open(path)
	if err != nil {
		return "error:" + err.Error()
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, io.LimitReader(f, maxFingerprintBytes)); err != nil {
		return "error:" + err.Error()
	}
	return fmt.Sprintf("sha256:%x:%d", h.Sum(nil), info.Size())
}

// newUntrustedSessionReceipt returns an empty receipt with no baseline. Only
// pre-execution hooks may capture a baseline.
func newUntrustedSessionReceipt(sessionID string) sessionReceipt {
	return sessionReceipt{SessionID: canonicalSessionID(sessionID), ModifiedCodeFiles: []string{}}
}

// newSessionReceipt returns an empty receipt and captures the baseline when
// git status succeeds in cwd.
func newSessionReceipt(sessionID, cwd string) sessionReceipt {
	r := sessionReceipt{SessionID: canonicalSessionID(sessionID), ModifiedCodeFiles: []string{}}
	if strings.TrimSpace(cwd) == "" {
		return r
	}
	fp, err := dirtyCodeFingerprints(cwd)
	if err != nil {
		return r
	}
	r.BaselineCaptured = true
	r.BaselineCWD = cwd
	r.BaselineDirtyFiles = fp
	r.ObservedDirtyFiles = make(map[string]string, len(fp))
	for k, v := range fp {
		r.ObservedDirtyFiles[k] = v
	}
	return r
}

// unobservedChanges returns the code files that are newly dirty or changed
// since the last observation, without updating the receipt.
func (r sessionReceipt) unobservedChanges() ([]string, map[string]string, error) {
	if !r.BaselineCaptured {
		return nil, nil, errNoBaseline
	}
	current, err := dirtyCodeFingerprints(r.BaselineCWD)
	if err != nil {
		return nil, nil, err
	}
	var changed []string
	for path, fp := range current {
		if r.ObservedDirtyFiles[path] != fp {
			changed = append(changed, path)
		}
	}
	for path := range r.ObservedDirtyFiles {
		if _, ok := current[path]; !ok {
			changed = append(changed, path)
		}
	}
	sort.Strings(changed)
	return changed, current, nil
}

// observeDirty records the current fingerprints and returns the code files
// that changed since the last observation.
func (r *sessionReceipt) observeDirty() ([]string, error) {
	changed, current, err := r.unobservedChanges()
	if err != nil {
		return nil, err
	}
	r.ObservedDirtyFiles = current
	return changed, nil
}

// trustedStopReceipt returns the session receipt that Stop may trust, with
// code changes made after the last hook call folded in. It returns false
// when the receipt is missing, unsafe or foreign, has no baseline, or when
// git status fails now; Stop then uses the git-dirty check.
func trustedStopReceipt(sessionID string) (sessionReceipt, bool) {
	r, err := loadSessionReceipt(sessionID)
	if err != nil || !r.BaselineCaptured {
		return sessionReceipt{}, false
	}
	changed, _, err := r.unobservedChanges()
	if err != nil {
		return sessionReceipt{}, false
	}
	if len(changed) > 0 {
		r.ModifiedCodeFiles = mergePaths(r.ModifiedCodeFiles, changed)
		r.UnverifiedCodeFiles = mergePaths(r.UnverifiedCodeFiles, changed)
		r.VerificationFresh = false
	}
	return r, true
}

// captureSessionStart writes a new receipt with the session baseline. An
// existing receipt keeps its baseline. When git status fails, nothing is
// written, and PostToolUse never captures a baseline: Stop then uses git status.
func captureSessionStart(input hookInput, now time.Time) error {
	path, ok := receiptPath(input.SessionID)
	if !ok || strings.TrimSpace(input.CWD) == "" {
		return nil
	}
	if _, err := ensureReceiptDir(true); err != nil {
		return err
	}
	return withReceiptLock(path, func() error {
		_, err := readReceiptFile(path, input.SessionID)
		if err == nil {
			return nil
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		r := newSessionReceipt(input.SessionID, input.CWD)
		if !r.BaselineCaptured {
			return nil
		}
		r.UpdatedAt = now.Format(time.RFC3339)
		return writeReceiptFile(path, r)
	})
}
