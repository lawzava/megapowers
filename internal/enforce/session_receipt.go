package enforce

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// brandName prefixes every per-session file this command writes. A rebrand
// changes only this constant.
const brandName = "megapowers"

// sessionReceipt is the per-session execution record that PostToolUse writes
// and Stop reads. It records what the session itself changed and whether a
// real verification command passed after the last code edit, so Stop does
// not depend on worktree state or on prose in the final message.
type sessionReceipt struct {
	SessionID           string   `json:"session_id"`
	ModifiedCodeFiles   []string `json:"modified_code_files"`
	UnverifiedCodeFiles []string `json:"unverified_code_files,omitempty"`
	VerificationFresh   bool     `json:"verification_fresh"`
	LastGateCmd         string   `json:"last_gate_cmd,omitempty"`
	LastGateAt          string   `json:"last_gate_at,omitempty"`
	UpdatedAt           string   `json:"updated_at,omitempty"`
	// BaselineCaptured is true when git status succeeded on the first hook
	// call. BaselineDirtyFiles holds the code files that were already dirty
	// then; ObservedDirtyFiles holds the fingerprints seen by the latest
	// hook call, so shell writes and changes to pre-existing dirt count as
	// session edits.
	BaselineCaptured   bool              `json:"baseline_captured"`
	BaselineCWD        string            `json:"baseline_cwd,omitempty"`
	BaselineDirtyFiles map[string]string `json:"baseline_dirty_files,omitempty"`
	ObservedDirtyFiles map[string]string `json:"observed_dirty_files,omitempty"`
}

const maxReceiptBytes = 1 << 20

var receiptStopLockTimeout = 2 * time.Second

var (
	safeSessionIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	unsafeIDCharPattern  = regexp.MustCompile(`[^A-Za-z0-9_-]`)
	exitCodeTextPattern  = regexp.MustCompile(`(?im)^(?:exit code|process exited with code|exit status)[:\s]+(-?\d+)\b`)
	failureMarkerPattern = regexp.MustCompile(`(?m)(^--- FAIL\b|^FAIL\b|\bFAILED\b|\b[1-9]\d*\s+(?:failed|failing|failures?)\b|^panic:|^npm ERR!|^error(?:\[E\d+\])?:|Command failed with exit code)`)
)

// verificationRunners are command prefixes, compared token by token after
// leading env assignments and wrappers are removed. The first token is
// compared by base name, so ./gradlew and /usr/bin/pytest also match.
var verificationRunners = [][]string{
	{"go", "test"}, {"go", "vet"},
	{"npm", "test"}, {"npm", "run", "test"}, {"pnpm", "test"}, {"pnpm", "run", "test"},
	{"yarn", "test"}, {"yarn", "run", "test"}, {"bun", "test"}, {"bun", "run", "test"},
	{"npx", "jest"}, {"npx", "vitest"}, {"npx", "playwright", "test"},
	{"vitest"}, {"jest"},
	{"pytest"}, {"python", "-m", "pytest"}, {"python3", "-m", "pytest"},
	{"uv", "run", "pytest"}, {"poetry", "run", "pytest"},
	{"cargo", "test"}, {"cargo", "check"},
	{"gradlew"}, {"mvn", "test"}, {"dotnet", "test"}, {"mix", "test"},
	{"bundle", "exec", "rspec"}, {"rspec"}, {"rails", "test"},
	{"turbo", "test"}, {"turbo", "run", "test"}, {"just", "test"}, {"bazel", "test"},
	{"make", "test"}, {"validate.sh"}, {"node", "--test"}, {"archlint"},
}

// receiptDir is the per-user receipt directory under os.TempDir().
func receiptDir() string {
	return filepath.Join(os.TempDir(), fmt.Sprintf("%s-enforce-%d", brandName, os.Getuid()))
}

// canonicalSessionID is the session ID stored in and compared against a
// receipt.
func canonicalSessionID(sessionID string) string {
	return strings.TrimSpace(sessionID)
}

// receiptPath returns the receipt file for a session inside receiptDir().
// IDs that are already safe map to themselves; any other ID maps to a
// sanitized prefix plus a hash suffix after a dot, a character that safe IDs
// cannot contain, so two different IDs never share a file.
func receiptPath(sessionID string) (string, bool) {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return "", false
	}
	name := sessionID
	if !safeSessionIDPattern.MatchString(sessionID) {
		clean := unsafeIDCharPattern.ReplaceAllString(sessionID, "_")
		if len(clean) > 64 {
			clean = clean[:64]
		}
		sum := sha256.Sum256([]byte(sessionID))
		name = clean + "." + hex.EncodeToString(sum[:])[:16]
	}
	return filepath.Join(receiptDir(), brandName+"-enforce-session-"+name+".json"), true
}

// loadSessionReceipt returns the verified receipt for sessionID while holding
// the receipt lock so Stop never trusts a stale fresh receipt while a writer
// is updating it. Any error, including a lock timeout or an unsafe directory
// or file, means the caller must not trust a receipt.
func loadSessionReceipt(sessionID string) (sessionReceipt, error) {
	path, ok := receiptPath(sessionID)
	if !ok {
		return sessionReceipt{}, fs.ErrNotExist
	}
	if _, err := ensureReceiptDir(false); err != nil {
		return sessionReceipt{}, err
	}
	var r sessionReceipt
	err := withReceiptLockTimeout(path, receiptStopLockTimeout, func() error {
		var readErr error
		r, readErr = readReceiptFile(path, sessionID)
		return readErr
	})
	if err != nil {
		return sessionReceipt{}, err
	}
	return r, nil
}

// readReceiptFile opens path without following a symlink, checks the opened
// file itself (regular, private, owned by the current user), and checks
// that the receipt belongs to sessionID. A missing file returns an error
// that matches fs.ErrNotExist.
func readReceiptFile(path, sessionID string) (sessionReceipt, error) {
	f, err := openNoFollow(path, os.O_RDONLY, 0)
	if err != nil {
		return sessionReceipt{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return sessionReceipt{}, err
	}
	if !info.Mode().IsRegular() {
		return sessionReceipt{}, fmt.Errorf("receipt %s is not a regular file", path)
	}
	if err := checkOwnedPrivate(info); err != nil {
		return sessionReceipt{}, fmt.Errorf("receipt: %w", err)
	}
	data, err := io.ReadAll(io.LimitReader(f, maxReceiptBytes))
	if err != nil {
		return sessionReceipt{}, err
	}
	var r sessionReceipt
	if err := json.Unmarshal(data, &r); err != nil {
		return sessionReceipt{}, fmt.Errorf("decode receipt: %w", err)
	}
	if r.SessionID != canonicalSessionID(sessionID) {
		return sessionReceipt{}, fmt.Errorf("receipt %s belongs to another session", path)
	}
	return r, nil
}

// writeReceiptFile replaces path atomically with a 0600 file. The caller
// prepares the directory with ensureReceiptDir.
func writeReceiptFile(path string, r sessionReceipt) error {
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName) // no-op after a successful rename
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

// handlePostToolUse records the tool call in the session receipt, then
// returns the post-edit bar-guard diagnostics for edit tools. Receipt
// errors go to stderr and never fail the hook.
func handlePostToolUse(input hookInput, advisory, ask bool, stderr io.Writer) hookResponse {
	if err := recordPostToolUse(input, time.Now().UTC()); err != nil {
		fmt.Fprintf(stderr, "megapowers-enforce: session receipt: %v\n", err)
	}
	return handleEditBarGuard(input, advisory, ask, true)
}

func recordPostToolUse(input hookInput, now time.Time) error {
	path, ok := receiptPath(input.SessionID)
	if !ok {
		return nil
	}
	var edited []string
	gateCmd := ""
	switch strings.ToLower(input.ToolName) {
	case "edit", "write", "multiedit", "notebookedit", "patch", "apply_patch":
		for _, p := range editedPaths(input.ToolInput) {
			if isCodeFile(p) {
				edited = append(edited, displayPath(p, input.CWD))
			}
		}
	case "bash", "shell", "exec_command", "run_command":
		cmd := firstString(input.ToolInput, "command", "cmd", "CommandLine")
		if strings.TrimSpace(cmd) != "" && bashSucceeded(input.ToolResponse) && runsVerification(cmd, blueprintGates(input.CWD), 0) {
			gateCmd = strings.TrimSpace(cmd)
		}
	}
	if _, err := ensureReceiptDir(true); err != nil {
		return err
	}
	return withReceiptLock(path, func() error {
		r, err := readReceiptFile(path, input.SessionID)
		if errors.Is(err, fs.ErrNotExist) {
			// Post-tool repo state is not a pre-execution baseline.
			r = newUntrustedSessionReceipt(input.SessionID)
		} else if err != nil {
			// An unsafe or foreign receipt is left in place; Stop then
			// distrusts it and falls back to the git check.
			return err
		}
		// Shell writes, and changes to files that were dirty before the
		// session, count as session edits.
		if shellEdits, err := r.observeDirty(); err == nil {
			edited = mergePaths(edited, shellEdits)
		}
		if len(edited) > 0 {
			r.ModifiedCodeFiles = mergePaths(r.ModifiedCodeFiles, edited)
			r.UnverifiedCodeFiles = mergePaths(r.UnverifiedCodeFiles, edited)
			r.VerificationFresh = false
		}
		if gateCmd != "" && len(edited) == 0 {
			r.VerificationFresh = true
			r.UnverifiedCodeFiles = nil
			r.LastGateCmd = gateCmd
			r.LastGateAt = now.Format(time.RFC3339)
		}
		if r.ModifiedCodeFiles == nil {
			r.ModifiedCodeFiles = []string{}
		}
		r.UpdatedAt = now.Format(time.RFC3339)
		return writeReceiptFile(path, r)
	})
}

func mergePaths(existing, add []string) []string {
	seen := make(map[string]bool, len(existing)+len(add))
	out := make([]string, 0, len(existing)+len(add))
	for _, p := range append(append([]string{}, existing...), add...) {
		if !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	sort.Strings(out)
	return out
}

func displayPath(p, cwd string) string {
	if cwd != "" && filepath.IsAbs(p) {
		if rel, err := filepath.Rel(cwd, p); err == nil && !strings.HasPrefix(rel, "..") {
			return filepath.ToSlash(rel)
		}
	}
	return filepath.ToSlash(p)
}

// editedPaths returns the file paths named by an edit tool's input: direct
// path keys, plus file headers in apply_patch or unified diff text.
func editedPaths(toolInput map[string]any) []string {
	var paths []string
	for _, k := range []string{"file_path", "filePath", "path", "notebook_path"} {
		if v, ok := toolInput[k].(string); ok && strings.TrimSpace(v) != "" {
			paths = append(paths, strings.TrimSpace(v))
		}
	}
	for _, v := range toolInput {
		if s, ok := v.(string); ok && strings.Contains(s, "\n") {
			paths = append(paths, patchHeaderPaths(s)...)
		}
		if items, ok := v.([]any); ok {
			for _, item := range items {
				if s, ok := item.(string); ok && strings.Contains(s, "\n") {
					paths = append(paths, patchHeaderPaths(s)...)
				}
			}
		}
	}
	return paths
}

func patchHeaderPaths(text string) []string {
	var paths []string
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimRight(line, "\r")
		for _, prefix := range []string{"*** Update File:", "*** Add File:", "*** Delete File:", "*** Move to:"} {
			if strings.HasPrefix(line, prefix) {
				if p := strings.TrimSpace(strings.TrimPrefix(line, prefix)); p != "" {
					paths = append(paths, p)
				}
			}
		}
		if strings.HasPrefix(line, "+++ ") || strings.HasPrefix(line, "--- ") {
			p := strings.TrimSpace(line[4:])
			if i := strings.IndexByte(p, '\t'); i >= 0 {
				p = p[:i]
			}
			if p != "/dev/null" && p != "" {
				p = strings.TrimPrefix(strings.TrimPrefix(p, "a/"), "b/")
				paths = append(paths, p)
			}
		}
	}
	return paths
}

// bashSucceeded reports whether a PostToolUse tool_response proves a zero
// exit. An explicit exit code decides. Without one, the response must carry
// no error or interruption flag and must contain non-empty output with no
// failure marker: an empty response proves nothing.
func bashSucceeded(resp any) bool {
	switch v := resp.(type) {
	case nil:
		return false
	case string:
		if m := exitCodeTextPattern.FindStringSubmatch(v); m != nil {
			return m[1] == "0"
		}
		return strings.TrimSpace(v) != "" && !failureMarkerPattern.MatchString(v)
	case map[string]any:
		for _, k := range []string{"is_error", "isError", "interrupted", "timed_out", "timedOut"} {
			if b, ok := v[k].(bool); ok && b {
				return false
			}
		}
		if b, ok := v["success"].(bool); ok && !b {
			return false
		}
		if s, ok := v["error"].(string); ok && strings.TrimSpace(s) != "" {
			return false
		}
		for _, k := range []string{"exit_code", "exitCode", "exit_status", "returncode", "returnCode", "code"} {
			if raw, present := v[k]; present && raw != nil {
				code, ok := numericCode(raw)
				return ok && code == 0
			}
		}
		var text strings.Builder
		for _, k := range []string{"stdout", "stderr", "output", "aggregated_output", "formatted_output", "content"} {
			if s, ok := v[k].(string); ok {
				text.WriteString(s)
				text.WriteByte('\n')
			}
		}
		out := text.String()
		if m := exitCodeTextPattern.FindStringSubmatch(out); m != nil {
			return m[1] == "0"
		}
		return strings.TrimSpace(out) != "" && !failureMarkerPattern.MatchString(out)
	default:
		return false
	}
}

func numericCode(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		return int(n), n == float64(int(n))
	case string:
		i, err := strconv.Atoi(strings.TrimSpace(n))
		return i, err == nil
	}
	return 0, false
}

// blueprintGates reads <cwd>/blueprint.json and returns each gate as a
// normalized space-joined command. Array gates join their arguments; string
// gates are tokenized like a shell command.
func blueprintGates(cwd string) []string {
	if strings.TrimSpace(cwd) == "" {
		return nil
	}
	f, err := os.Open(filepath.Join(cwd, "blueprint.json"))
	if err != nil {
		return nil
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxReceiptBytes))
	if err != nil {
		return nil
	}
	var doc struct {
		Gates map[string]any `json:"gates"`
	}
	if json.Unmarshal(data, &doc) != nil {
		return nil
	}
	var gates []string
	for _, g := range doc.Gates {
		var tokens []string
		switch v := g.(type) {
		case string:
			tokens = tokenizeShell(v)
		case []any:
			for _, a := range v {
				s, ok := a.(string)
				if !ok {
					tokens = nil
					break
				}
				tokens = append(tokens, s)
			}
		}
		if len(tokens) > 0 {
			gates = append(gates, strings.Join(tokens, " "))
		}
	}
	sort.Strings(gates)
	return gates
}

// shellOptions is the errexit and pipefail state at one point of a command.
type shellOptions struct {
	errexit, pipefail bool
}

// runsVerification reports whether the command's exit status is the exit
// status of a recognized verification command that really ran. The check
// must not be backgrounded and must not follow `||`. Only `&&` may follow
// it, plus pipes under `set -o pipefail` and `;` or newlines under `set -e`.
// Shell options are tracked in order, so `set +e` and `set +o pipefail`
// undo earlier settings. Under `set -e`, a gate inside an && list does not
// count when a `;` follows the list: errexit ignores failures there.
func runsVerification(command string, gates []string, depth int) bool {
	if depth > 4 {
		return false
	}
	segs := splitShellSegmentsDetailed(command)
	var opts shellOptions
	for i, seg := range segs {
		tokens := stripLeadingEnvAndWrappers(tokenizeShell(seg.text))
		if len(tokens) == 0 {
			continue
		}
		if tokens[0] == "set" {
			if !seg.subshell {
				opts = applyShellSet(opts, tokens[1:])
			}
			continue
		}
		prevSep := ""
		if i > 0 {
			prevSep = segs[i-1].sep
		}
		// A gate inside a ( ... ) subshell is not credited: the subshell
		// can reset errexit and mask the gate's failure.
		if seg.background || seg.subshell || prevSep == "||" {
			continue
		}
		isGate := isVerificationCommand(tokens, gates)
		if !isGate {
			if inner, ok := nestedShellScript(tokens); ok {
				isGate = runsVerification(inner, gates, depth+1)
			}
		}
		if isGate && statusPropagates(segs[i:], opts, prevSep == "&&") {
			return true
		}
	}
	return false
}

// statusPropagates walks the gate segment and the segments after it. It
// reports whether a gate failure is the command's failure. inAndList is
// true when the gate follows `&&`.
func statusPropagates(rest []shellSegment, opts shellOptions, inAndList bool) bool {
	for k, seg := range rest {
		if seg.background {
			return false
		}
		if k > 0 && !seg.subshell {
			if tokens := stripLeadingEnvAndWrappers(tokenizeShell(seg.text)); len(tokens) > 0 && tokens[0] == "set" {
				opts = applyShellSet(opts, tokens[1:])
			}
		}
		switch seg.sep {
		case "":
		case "&&":
			inAndList = true
		case "|", "|&":
			if !opts.pipefail {
				return false
			}
		case ";", "\n":
			// errexit ignores a failure inside an && list, so a later
			// command could mask a skipped or failed gate. Otherwise a
			// failure stops the shell here, so later commands cannot
			// mask it.
			if !opts.errexit || inAndList {
				return false
			}
			return true
		default:
			return false
		}
	}
	return true
}

// applyShellSet applies one `set` command's arguments to opts in order.
func applyShellSet(opts shellOptions, args []string) shellOptions {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" || len(a) < 2 || (a[0] != '-' && a[0] != '+') || strings.HasPrefix(a, "--") {
			break
		}
		on := a[0] == '-'
		takesName := false
		for _, c := range a[1:] {
			switch c {
			case 'e':
				opts.errexit = on
			case 'o':
				takesName = true
			}
		}
		if takesName && i+1 < len(args) {
			i++
			switch args[i] {
			case "pipefail":
				opts.pipefail = on
			case "errexit":
				opts.errexit = on
			}
		}
	}
	return opts
}

func isVerificationCommand(tokens []string, gates []string) bool {
	norm := append([]string{filepath.Base(tokens[0])}, tokens[1:]...)
	if (norm[0] == "bash" || norm[0] == "sh") && len(tokens) > 1 && filepath.Base(tokens[1]) == "validate.sh" {
		return true
	}
	for _, prefix := range verificationRunners {
		if len(norm) < len(prefix) {
			continue
		}
		match := true
		for j, want := range prefix {
			if norm[j] != want {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	joined := strings.Join(tokens, " ")
	for _, g := range gates {
		if joined == g || strings.HasPrefix(joined, g+" ") {
			return true
		}
	}
	return false
}
