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
	"slices"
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
	SessionID           string                       `json:"session_id"`
	ModifiedCodeFiles   []string                     `json:"modified_code_files"`
	UnverifiedCodeFiles []string                     `json:"unverified_code_files,omitempty"`
	VerificationFresh   bool                         `json:"verification_fresh"`
	FailedCommands      map[string]bool              `json:"failed_commands,omitempty"`
	FailedGates         map[string]bool              `json:"failed_gates,omitempty"`
	PassedGates         map[string]map[string]string `json:"passed_gates,omitempty"`
	LastGateCmd         string                       `json:"last_gate_cmd,omitempty"`
	LastGateAt          string                       `json:"last_gate_at,omitempty"`
	UpdatedAt           string                       `json:"updated_at,omitempty"`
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
	passMarkerPattern    = regexp.MustCompile(`(?im)^(?:ok|pass|build success(?:ful)?|success)\b|\b[1-9]\d*\s+passed\b`)
	incompletePattern    = regexp.MustCompile(`(?im)^(?:(?:command |process )?(?:interrupted|cancelled|canceled|timed out|aborted|background task|failure|running in (?:the )?background(?:[ \t]+with ID\b.*)?)[.! \t\r]*$|(?:fail|failed|(?:\[INFO\] )?BUILD FAILURE|# fail [1-9]\d*)\b)`)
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
	cmd := ""
	switch strings.ToLower(input.ToolName) {
	case "edit", "write", "multiedit", "notebookedit", "patch", "apply_patch":
		cwd := resolvedCWD(input.CWD)
		for _, p := range editedPaths(input.ToolInput) {
			if isCodeFile(p) {
				if !filepath.IsAbs(p) {
					p = filepath.Join(cwd, p)
				}
				edited = append(edited, physicalEditPath(p))
			}
		}
	case "bash", "shell", "exec_command", "run_command":
		cmd = strings.TrimSpace(firstString(input.ToolInput, "command", "cmd", "CommandLine"))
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
		// The tool resolves relative arguments from its cwd, but membership
		// is relative to the repository captured for this session.
		if len(edited) > 0 {
			base := input.CWD
			if r.BaselineCaptured {
				base = r.BaselineCWD
			}
			if root := canonicalRepoRoot(base); root != "" {
				local := edited[:0]
				for _, file := range edited {
					if rel, err := filepath.Rel(root, file); err == nil && filepath.IsLocal(rel) {
						local = append(local, filepath.ToSlash(rel))
					}
				}
				edited = local
			}
		}
		// Shell writes, and changes to files that were dirty before the
		// session, count as session edits.
		if shellEdits, err := r.observeDirty(); err == nil {
			edited = mergePaths(edited, shellEdits)
		}
		r.markEdited(edited)
		if cmd != "" {
			event := strings.TrimSpace(input.HookEventName)
			foreground := event == "PostToolUse" && input.ToolName == "Bash" && input.ToolInput["run_in_background"] != true
			passed := !strings.EqualFold(event, "PostToolUseFailure") && !input.IsInterrupt && input.AgyError == "" && bashSucceeded(input.ToolResponse, foreground)
			if len(edited) == 0 || !passed {
				r.recordCheck(cmd, input.CWD, passed, now)
			}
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

// A new file may not exist yet. Resolve the nearest existing parent.
func physicalEditPath(p string) string {
	for parent := filepath.Clean(p); ; parent = filepath.Dir(parent) {
		if resolved, err := filepath.EvalSymlinks(parent); err == nil {
			if suffix, err := filepath.Rel(parent, p); err == nil {
				return filepath.Join(resolved, suffix)
			}
		}
		if filepath.Dir(parent) == parent {
			return p
		}
	}
}

func resolvedCWD(cwd string) string {
	if cwd != "" {
		if dir, err := filepath.EvalSymlinks(cwd); err == nil {
			return dir
		}
	}
	return cwd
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

// A Claude foreground PostToolUse carries success even for silent tools.
// Other hosts need a zero status or affirmative runner output.
func bashSucceeded(resp any, foreground bool) bool {
	var text strings.Builder
	zero := false
	switch v := resp.(type) {
	case string:
		text.WriteString(v)
	case map[string]any:
		_, stdout := v["stdout"].(string)
		_, stderr := v["stderr"].(string)
		zero = foreground && stdout && stderr && v["interrupted"] == false && v["isImage"] == false
		if status, ok := v["status"]; ok {
			switch status {
			case "completed", "success", "succeeded", "passed", "ok", float64(0):
			default:
				return false
			}
		}
		for _, k := range []string{"is_error", "isError", "interrupted", "is_interrupt", "timed_out", "timedOut", "cancelled", "canceled", "backgroundTaskId", "background_task_id", "error", "signal", "aborted"} {
			if value := v[k]; value != nil && value != false && value != "" {
				return false
			}
		}
		if value, ok := v["success"]; ok && value != true {
			return false
		}
		for _, k := range []string{"exit_code", "exitCode", "exit_status", "returncode", "returnCode", "code"} {
			if raw, present := v[k]; present {
				code, ok := numericCode(raw)
				if !ok || code != 0 {
					return false
				}
				zero = true
			}
		}
		for _, k := range []string{"stdout", "stderr", "output", "aggregated_output", "formatted_output", "content"} {
			if s, ok := v[k].(string); ok {
				text.WriteString(s)
				text.WriteByte('\n')
			}
		}
	default:
		return false
	}
	out := text.String()
	for _, m := range exitCodeTextPattern.FindAllStringSubmatch(out, -1) {
		if m[1] != "0" {
			return false
		}
		zero = true
	}
	return (zero || passMarkerPattern.MatchString(out)) && !failureMarkerPattern.MatchString(out) && !incompletePattern.MatchString(out)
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

func blueprintGates(root string) ([]string, verificationScopes) {
	if root == "" {
		return nil, nil
	}
	f, err := openNonBlockNoFollow(filepath.Join(root, "blueprint.json"))
	if err != nil {
		return nil, nil
	}
	defer f.Close()
	if info, err := f.Stat(); err != nil || !info.Mode().IsRegular() {
		return nil, nil
	}
	data, err := io.ReadAll(io.LimitReader(f, maxReceiptBytes))
	if err != nil {
		return nil, nil
	}
	var doc struct {
		Gates  map[string]any  `json:"gates"`
		Scopes json.RawMessage `json:"verification_scopes"`
	}
	if json.Unmarshal(data, &doc) != nil {
		if strings.Contains(string(data), `"verification_scopes"`) {
			return nil, verificationScopes{}
		}
		return nil, nil
	}
	if doc.Scopes != nil {
		return nil, parseScopes(doc.Scopes, doc.Gates)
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
	return gates, nil
}

// shellOptions is the errexit and pipefail state at one point of a command.
type shellOptions struct {
	errexit, pipefail bool
}

type verificationRun struct {
	tokens       []string
	command, dir string
	unresolved   bool
}

// verificationRuns collects checks whose success the shell proves. The check
// must not be backgrounded and must not follow `||`. Only `&&` may follow
// it, plus pipes under `set -o pipefail` and `;` or newlines under `set -e`.
// Shell options are tracked in order, so `set +e` and `set +o pipefail`
// undo earlier settings. Under `set -e`, a gate inside an && list does not
// count when a `;` follows the list: errexit ignores failures there.
func verificationRuns(command string, gates []string, depth int, root, cwd string) []verificationRun {
	if depth > 4 {
		return nil
	}
	segs := splitShellSegmentsDetailed(command)
	var opts, chain shellOptions
	var runs []verificationRun
	unresolved := false
	for i, seg := range segs {
		if i == 0 || !slices.Contains([]string{"&&", "|", "|&"}, segs[i-1].sep) {
			chain = opts
		}
		conditional := seg.orRHS
		tokens := stripLeadingEnvAndWrappers(tokenizeShell(seg.text))
		if len(tokens) == 0 {
			continue
		}
		if tokens[0] == "cd" || tokens[0] == "pushd" || tokens[0] == "popd" {
			if conditional || unresolved || tokens[0] != "cd" || len(tokens) != 2 || seg.sep != "&&" || seg.subshell || seg.background || !simpleArg.MatchString(tokens[1]) || tokens[1] == "-" {
				unresolved = true
				continue
			}
			target := tokens[1]
			if !filepath.IsAbs(target) {
				target = filepath.Join(cwd, target)
			}
			next, err := filepath.EvalSymlinks(target)
			info, statErr := os.Stat(next)
			if err != nil || statErr != nil || !info.IsDir() || canonicalRepoRoot(next) != root {
				unresolved = true
			} else {
				cwd = next
			}
			continue
		}
		if tokens[0] == "set" {
			opts = segmentOptions(opts, seg, tokens[1:])
			// A later stage in this && chain runs only if this set ran.
			// Outside the chain, a skipped set proves nothing.
			local := seg
			local.andRHS = false
			chain = segmentOptions(chain, local, tokens[1:])
			continue
		}
		// A gate inside a ( ... ) subshell is not credited: the subshell
		// can reset errexit and mask the gate's failure.
		if seg.background || seg.subshell || conditional || !statusPropagates(segs[i:], chain, seg.andRHS) {
			continue
		}
		if isVerificationCommand(tokens, gates) {
			runs = append(runs, verificationRun{tokens, strings.TrimSpace(seg.text), displayPath(cwd, root), unresolved})
		} else if inner, ok := nestedShellScript(tokens); ok {
			for _, nested := range verificationRuns(inner, gates, depth+1, root, cwd) {
				nested.unresolved = nested.unresolved || unresolved
				runs = append(runs, nested)
			}
		}
	}
	return runs
}

// statusPropagates walks the gate segment and the segments after it. It
// reports whether a gate failure is the command's failure. inAndList is
// true when the gate follows `&&`.
func statusPropagates(rest []shellSegment, opts shellOptions, inAndList bool) bool {
	for k, seg := range rest {
		if seg.background {
			return false
		}
		if k > 0 {
			if tokens := stripLeadingEnvAndWrappers(tokenizeShell(seg.text)); len(tokens) > 0 && tokens[0] == "set" {
				opts = segmentOptions(opts, seg, tokens[1:])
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
			if !opts.errexit || inAndList || seg.noErrexit {
				return false
			}
			return true
		default:
			return false
		}
	}
	return true
}

func segmentOptions(opts shellOptions, seg shellSegment, args []string) shellOptions {
	if seg.subshell || seg.background {
		return opts
	}
	next := applyShellSet(opts, args)
	if seg.orRHS || seg.andRHS || seg.pipeline {
		// A possibly skipped set cannot prove an option is on, but it
		// might turn one off.
		next.errexit = next.errexit && opts.errexit
		next.pipefail = next.pipefail && opts.pipefail
	}
	return next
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
