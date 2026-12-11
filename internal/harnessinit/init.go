// Package harnessinit implements `megapowers init`: auto-detects local agent
// harnesses (Claude Code, Codex, OpenCode, Cursor), installs the unified binary
// under ~/.config/<brand>/bin/, writes absolute-path hooks idempotently, and
// runs doctor + Factory Readiness checks.
package harnessinit

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/lawzava/megapowers/internal/brand"
	"github.com/lawzava/megapowers/internal/doctor"
	"github.com/lawzava/megapowers/internal/readiness"
)

// Result summarizes what init detected and installed.
type Result struct {
	Brand      string            `json:"brand"`
	DryRun     bool              `json:"dry_run"`
	BinaryOnly bool              `json:"binary_only,omitempty"`
	Mode       string            `json:"mode"`
	BinaryPath string            `json:"binary_path"`
	Harnesses  []string          `json:"harnesses"`
	Actions    []string          `json:"actions"`
	Doctor     *doctor.Report    `json:"doctor,omitempty"`
	Readiness  *readiness.Report `json:"readiness,omitempty"`
}

// Options configures Init.
type Options struct {
	Home       string
	Repo       string
	BinDir     string
	SourceBin  string
	Harnesses  []string // empty = auto-detect
	Mode       string   // ask (default), block, advisory
	BinaryOnly bool     // install binary only (e.g. for megapowers-factory companion users)
	DryRun     bool
	RunDoctor  bool
	RunReady   bool
}

// Run executes the `init` subcommand.
func Run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	fs.SetOutput(stderr)
	harnessFlag := fs.String("harness", "auto", "harnesses to configure: auto or comma-separated claude,codex,opencode,cursor,antigravity")
	mode := fs.String("mode", "ask", "hook mode for Claude/Cursor/Antigravity: ask, block, or advisory")
	home := fs.String("home", "", "home directory (defaults to user home)")
	repo := fs.String("repo", ".", "repository root for readiness check")
	binDir := fs.String("bin-dir", "", "override binary install directory (defaults to ~/.config/<brand>/bin)")
	sourceBin := fs.String("source-bin", "", "override source binary path (defaults to current executable)")
	binaryOnly := fs.Bool("binary-only", false, "install the CLI binary without writing harness hook files (for companion plugin users)")
	dryRun := fs.Bool("dry-run", false, "print planned actions without modifying files")
	noDoctor := fs.Bool("no-doctor", false, "skip doctor diagnostics after init")
	noReady := fs.Bool("no-ready", false, "skip Factory Readiness scorecard after init")
	asJSON := fs.Bool("json", false, "emit JSON output")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}

	opts := Options{
		Home:       strings.TrimSpace(*home),
		Repo:       strings.TrimSpace(*repo),
		BinDir:     strings.TrimSpace(*binDir),
		SourceBin:  strings.TrimSpace(*sourceBin),
		Mode:       strings.ToLower(strings.TrimSpace(*mode)),
		BinaryOnly: *binaryOnly,
		DryRun:     *dryRun,
		RunDoctor:  !*noDoctor,
		RunReady:   !*noReady,
	}
	if opts.Home == "" {
		var err error
		opts.Home, err = os.UserHomeDir()
		if err != nil {
			fmt.Fprintf(stderr, "init: resolve home: %v\n", err)
			return 1
		}
	}
	if *harnessFlag != "" && *harnessFlag != "auto" {
		for _, part := range strings.Split(*harnessFlag, ",") {
			h := strings.ToLower(strings.TrimSpace(part))
			if h != "" {
				opts.Harnesses = append(opts.Harnesses, h)
			}
		}
	}

	res, err := Execute(opts)
	if err != nil {
		fmt.Fprintf(stderr, "init: %v\n", err)
		return 1
	}
	if *asJSON {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(res)
		return 0
	}
	FormatText(stdout, res)
	return 0
}

// Execute installs the binary and configures detected or requested harnesses.
func Execute(opts Options) (Result, error) {
	b := brand.Current()
	if opts.Mode == "" {
		opts.Mode = "ask"
	}
	switch opts.Mode {
	case "ask", "block", "advisory":
	default:
		return Result{}, fmt.Errorf("invalid mode %q (expected ask, block, or advisory)", opts.Mode)
	}
	if strings.TrimSpace(opts.Home) == "" {
		return Result{}, errors.New("home directory is required")
	}
	if strings.TrimSpace(opts.Repo) == "" {
		opts.Repo = "."
	}

	binDir := opts.BinDir
	if binDir == "" {
		binDir = brand.BinDir(opts.Home)
	}
	binName := b.CLI
	if runtime.GOOS == "windows" {
		binName += ".exe"
	}
	// Resolve targetBin to one canonical absolute path before copying or writing hooks.
	targetBin, err := filepath.Abs(filepath.Join(binDir, binName))
	if err != nil {
		return Result{}, fmt.Errorf("resolve install path: %w", err)
	}

	explicitHarnesses := len(opts.Harnesses) > 0
	var harnesses []string
	if !opts.BinaryOnly {
		harnesses = opts.Harnesses
		if !explicitHarnesses {
			harnesses = DetectHarnesses(opts.Home)
		}
		for i, h := range harnesses {
			if h == "agy" {
				h = "antigravity"
				harnesses[i] = h
			}
			switch h {
			case "claude", "codex", "opencode", "cursor", "antigravity":
			default:
				return Result{}, fmt.Errorf("unsupported harness %q (expected claude, codex, opencode, cursor, antigravity)", h)
			}
		}
	}

	res := Result{
		Brand:      b.Slug,
		DryRun:     opts.DryRun,
		BinaryOnly: opts.BinaryOnly,
		Mode:       opts.Mode,
		BinaryPath: targetBin,
		Harnesses:  harnesses,
	}

	// 1. Install binary into ~/.config/<brand>/bin/<cli>.
	src := opts.SourceBin
	if src == "" {
		exe, err := os.Executable()
		if err != nil {
			return Result{}, fmt.Errorf("resolve executable: %w", err)
		}
		src = exe
	}
	if opts.DryRun {
		res.Actions = append(res.Actions, fmt.Sprintf("would install binary %s -> %s", src, targetBin))
	} else {
		if err := installBinaryAtomic(src, targetBin); err != nil {
			return Result{}, err
		}
		res.Actions = append(res.Actions, fmt.Sprintf("installed binary at %s", targetBin))
	}

	// 2. Configure each detected harness idempotently using absolute binary path.
	if opts.BinaryOnly {
		res.Actions = append(res.Actions, "binary-only mode: skipped harness hook configuration")
	} else {
		for _, h := range harnesses {
			var action string
			var err error
			switch h {
			case "claude":
				action, err = configureClaude(opts.Home, targetBin, opts.Mode, opts.DryRun, explicitHarnesses, b)
			case "codex":
				action, err = configureCodex(opts.Home, targetBin, opts.Mode, opts.DryRun, b)
			case "opencode":
				action, err = configureOpenCode(opts.Home, opts.DryRun, b)
			case "cursor":
				action, err = configureCursor(opts.Home, targetBin, opts.Mode, opts.DryRun, b)
			case "antigravity":
				action, err = configureAntigravity(opts.Home, targetBin, opts.Mode, opts.DryRun, b)
			}
			if err != nil {
				return Result{}, fmt.Errorf("configure %s: %w", h, err)
			}
			res.Actions = append(res.Actions, action)
		}
		if len(harnesses) == 0 {
			res.Actions = append(res.Actions, "no installed harness directories detected (~/.claude, ~/.codex, ~/.config/opencode, ~/.cursor, ~/.gemini/config); pass --harness to configure explicitly")
		}
	}

	if opts.RunDoctor {
		rep := doctor.Inspect(opts.Repo, opts.Home)
		res.Doctor = &rep
	}
	if opts.RunReady {
		if rep, err := readiness.Audit(opts.Repo, opts.Home); err == nil {
			res.Readiness = &rep
		}
	}
	return res, nil
}

// DetectHarnesses returns installed harness names in deterministic order.
func DetectHarnesses(home string) []string {
	var found []string
	checks := []struct {
		name string
		dir  string
	}{
		{"claude", filepath.Join(home, ".claude")},
		{"codex", filepath.Join(home, ".codex")},
		{"opencode", filepath.Join(home, ".config", "opencode")},
		{"cursor", filepath.Join(home, ".cursor")},
		{"antigravity", filepath.Join(home, ".gemini", "config")},
	}
	for _, c := range checks {
		if info, err := os.Stat(c.dir); err == nil && info.IsDir() {
			found = append(found, c.name)
		}
	}
	return found
}

// FormatText renders the init summary, doctor output, and readiness scorecard.
func FormatText(w io.Writer, res Result) {
	b := brand.Current()
	prefix := ""
	if res.DryRun {
		prefix = " (dry-run)"
	}
	fmt.Fprintf(w, "%s init%s\n", b.DisplayName, prefix)
	for _, a := range res.Actions {
		fmt.Fprintf(w, "  - %s\n", a)
	}
	if res.Doctor != nil {
		fmt.Fprintln(w)
		doctor.FormatText(w, *res.Doctor)
	}
	if res.Readiness != nil {
		fmt.Fprintln(w)
		readiness.FormatText(w, *res.Readiness)
	}
}

func quoteCommandPath(p string) string {
	if runtime.GOOS == "windows" {
		if strings.ContainsAny(p, " \t\"&()^%!") {
			return `"` + strings.ReplaceAll(p, `"`, `\"`) + `"`
		}
		return p
	}
	safe := true
	for i := 0; i < len(p); i++ {
		c := p[i]
		isSafe := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
			c == '/' || c == '.' || c == '_' || c == '-' || c == ':' || c == '@' || c == '+'
		if !isSafe {
			safe = false
			break
		}
	}
	if safe {
		return p
	}
	// POSIX single quoting preserves every character including $, `, \, spaces, and glob chars.
	return "'" + strings.ReplaceAll(p, "'", `'\''`) + "'"
}

func enforceCommand(absBin, hookMode, modeFlag, harness string) string {
	cmd := quoteCommandPath(absBin) + " enforce"
	if harness != "" {
		cmd += " --harness " + harness
	}
	cmd += " --mode " + hookMode
	switch modeFlag {
	case "ask":
		cmd += " --ask"
	case "advisory":
		cmd += " --advisory"
	}
	return cmd
}

func configureClaude(home, absBin, mode string, dryRun, explicit bool, b brand.Meta) (string, error) {
	path := filepath.Join(home, ".claude", "settings.json")
	doc, err := readJSONMap(path)
	if err != nil {
		return "", err
	}
	// Avoid double-registering hooks when the megapowers-factory companion
	// plugin already owns Claude hooks (unless the user forced --harness claude).
	// Also prune any previously installed managed user hooks while preserving unrelated ones.
	if !explicit && brand.ClaudeCompanionEnabled(doc, b) {
		pruned := pruneManagedHookEntries(doc, b)
		if pruned > 0 {
			if dryRun {
				return fmt.Sprintf("would prune %d duplicate managed Claude user hook(s) in %s (%s companion plugin owns hooks)", pruned, path, b.CompanionPlugin), nil
			}
			if err := writeJSONAtomic(path, doc); err != nil {
				return "", err
			}
			return fmt.Sprintf("pruned %d duplicate managed Claude user hook(s) in %s (%s companion plugin owns hooks)", pruned, path, b.CompanionPlugin), nil
		}
		return fmt.Sprintf("skipped Claude user hooks in %s (%s companion plugin already owns hooks; pass --harness claude to override)", path, b.CompanionPlugin), nil
	}
	if dryRun {
		return fmt.Sprintf("would merge Claude Code hooks into %s (%s)", path, absBin), nil
	}
	hooksMap := ensureMap(doc, "hooks")
	mergeEventGroup(hooksMap, "SessionStart", "", enforceCommand(absBin, "session-start", "", ""), 5, b)
	mergeEventGroup(hooksMap, "PreToolUse", "Bash", enforceCommand(absBin, "pre-tool-use", mode, ""), 5, b)
	mergeEventGroup(hooksMap, "PreToolUse", "Edit|Write|MultiEdit", enforceCommand(absBin, "bar-guard", mode, ""), 5, b)
	mergeEventGroup(hooksMap, "PostToolUse", "Edit|Write|MultiEdit|NotebookEdit|Bash", enforceCommand(absBin, "post-tool-use", mode, ""), 5, b)
	mergeEventGroup(hooksMap, "Stop", "", enforceCommand(absBin, "stop", mode, ""), 5, b)
	mergeEventGroup(hooksMap, "PostCompact", "", enforceCommand(absBin, "post-compact", "", ""), 5, b)
	if err := writeJSONAtomic(path, doc); err != nil {
		return "", err
	}
	return fmt.Sprintf("configured Claude Code hooks in %s", path), nil
}

func configureCodex(home, absBin, mode string, dryRun bool, b brand.Meta) (string, error) {
	path := filepath.Join(home, ".codex", "hooks.json")
	if dryRun {
		return fmt.Sprintf("would merge Codex CLI hooks into %s (%s)", path, absBin), nil
	}
	doc, err := readJSONMap(path)
	if err != nil {
		return "", err
	}
	hooksMap := ensureMap(doc, "hooks")
	preMode := ""
	if mode == "advisory" {
		preMode = "advisory"
	}
	stopMode := "advisory"
	if mode == "block" {
		stopMode = ""
	}
	mergeEventGroup(hooksMap, "PreToolUse", "Bash", enforceCommand(absBin, "pre-tool-use", preMode, ""), 5, b)
	mergeEventGroup(hooksMap, "Stop", "", enforceCommand(absBin, "stop", stopMode, ""), 5, b)
	mergeEventGroup(hooksMap, "SessionStart", "", enforceCommand(absBin, "session-start", "", ""), 5, b)
	if err := writeJSONAtomic(path, doc); err != nil {
		return "", err
	}
	return fmt.Sprintf("configured Codex CLI hooks in %s", path), nil
}

func configureOpenCode(home string, dryRun bool, b brand.Meta) (string, error) {
	path := filepath.Join(home, ".config", "opencode", "opencode.json")
	if dryRun {
		return fmt.Sprintf("would register %s in %s", b.OpenCodePackage, path), nil
	}
	doc, err := readJSONMap(path)
	if err != nil {
		return "", err
	}
	var plugins []any
	if existing, ok := doc["plugin"].([]any); ok {
		plugins = existing
	}
	if registered, _ := brand.OpenCodePluginStatus(doc, b); !registered {
		plugins = append(plugins, b.OpenCodePackage)
	}
	doc["plugin"] = plugins
	if err := writeJSONAtomic(path, doc); err != nil {
		return "", err
	}
	return fmt.Sprintf("registered %s in %s", b.OpenCodePackage, path), nil
}

func configureCursor(home, absBin, mode string, dryRun bool, b brand.Meta) (string, error) {
	path := filepath.Join(home, ".cursor", "hooks.json")
	if dryRun {
		return fmt.Sprintf("would merge Cursor hooks into %s (%s)", path, absBin), nil
	}
	doc, err := readJSONMap(path)
	if err != nil {
		return "", err
	}
	if _, ok := doc["version"]; !ok {
		doc["version"] = 1
	}
	hooksMap := ensureMap(doc, "hooks")
	mergeCursorEvent(hooksMap, "beforeShellExecution", enforceCommand(absBin, "pre-tool-use", mode, "cursor"), b)
	mergeCursorEvent(hooksMap, "stop", enforceCommand(absBin, "stop", mode, "cursor"), b)
	if err := writeJSONAtomic(path, doc); err != nil {
		return "", err
	}
	return fmt.Sprintf("configured Cursor hooks in %s", path), nil
}

func configureAntigravity(home, absBin, mode string, dryRun bool, b brand.Meta) (string, error) {
	path := filepath.Join(home, ".gemini", "config", "hooks.json")
	if dryRun {
		return fmt.Sprintf("would merge Antigravity hooks into %s (%s)", path, absBin), nil
	}
	doc, err := readJSONMap(path)
	if err != nil {
		return "", err
	}
	beforeJSON, _ := json.Marshal(doc)
	entry := ensureMap(doc, b.Slug)
	const editMatcher = "edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content"
	const postMatcher = "run_command|" + editMatcher
	mergeFlatEvent(entry, "SessionStart", enforceCommand(absBin, "session-start", "", "antigravity"), 5, b)
	mergeEventGroup(entry, "PreToolUse", "run_command", enforceCommand(absBin, "pre-tool-use", mode, "antigravity"), 5, b)
	mergeEventGroup(entry, "PreToolUse", editMatcher, enforceCommand(absBin, "bar-guard", mode, "antigravity"), 5, b)
	mergeEventGroup(entry, "PostToolUse", postMatcher, enforceCommand(absBin, "post-tool-use", mode, "antigravity"), 5, b)
	mergeFlatEvent(entry, "Stop", enforceCommand(absBin, "stop", mode, "antigravity"), 5, b)
	afterJSON, _ := json.Marshal(doc)
	if _, statErr := os.Stat(path); statErr == nil && bytes.Equal(beforeJSON, afterJSON) {
		return fmt.Sprintf("Antigravity hooks already up to date in %s", path), nil
	}
	if err := writeJSONAtomic(path, doc); err != nil {
		return "", err
	}
	return fmt.Sprintf("configured Antigravity hooks in %s", path), nil
}

func mergeFlatEvent(entry map[string]any, event, command string, timeout int, b brand.Meta) {
	var kept []any
	if existing, ok := entry[event].([]any); ok {
		for _, item := range existing {
			if m, ok := item.(map[string]any); ok {
				if cmd, _ := m["command"].(string); brand.IsManagedHookCommand(cmd, b) {
					continue
				}
			}
			kept = append(kept, item)
		}
	}
	entry[event] = append(kept, map[string]any{
		"type":    "command",
		"command": command,
		"timeout": timeout,
	})
}

// companionOwnedClaudeHooks lists the exact (event, matcher) pairs registered
// by plugins/megapowers-factory/hooks/hooks.json so pruning removes only
// duplicate companion-owned hooks and never touches custom user events.
var companionOwnedClaudeHooks = map[string]map[string]bool{
	"SessionStart": {"": true},
	"PreToolUse":   {"Bash": true, "Edit|Write|MultiEdit": true},
	"PostToolUse":  {"Edit|Write|MultiEdit|NotebookEdit|Bash": true},
	"Stop":         {"": true},
	"PostCompact":  {"": true},
}

func pruneManagedHookEntries(doc map[string]any, b brand.Meta) int {
	hooksMap, ok := doc["hooks"].(map[string]any)
	if !ok {
		return 0
	}
	pruned := 0
	for event, rawGroups := range hooksMap {
		ownedMatchers, eventOwned := companionOwnedClaudeHooks[event]
		if !eventOwned {
			continue
		}
		groups, ok := rawGroups.([]any)
		if !ok {
			continue
		}
		var keptGroups []any
		for _, item := range groups {
			m, ok := item.(map[string]any)
			if !ok {
				keptGroups = append(keptGroups, item)
				continue
			}
			matcher, _ := m["matcher"].(string)
			if !ownedMatchers[matcher] {
				keptGroups = append(keptGroups, item)
				continue
			}
			list, ok := m["hooks"].([]any)
			if !ok {
				keptGroups = append(keptGroups, item)
				continue
			}
			var kept []any
			for _, hookItem := range list {
				if h, ok := hookItem.(map[string]any); ok {
					if cmd, _ := h["command"].(string); brand.IsManagedHookCommand(cmd, b) {
						pruned++
						continue
					}
				}
				kept = append(kept, hookItem)
			}
			if len(kept) > 0 {
				m["hooks"] = kept
				keptGroups = append(keptGroups, m)
			}
		}
		if len(keptGroups) == 0 {
			delete(hooksMap, event)
		} else {
			hooksMap[event] = keptGroups
		}
	}
	if len(hooksMap) == 0 {
		delete(doc, "hooks")
	}
	return pruned
}

func mergeEventGroup(hooksMap map[string]any, event, matcher, command string, timeout int, b brand.Meta) {
	var groups []any
	if existing, ok := hooksMap[event].([]any); ok {
		for _, item := range existing {
			m, ok := item.(map[string]any)
			if !ok {
				groups = append(groups, item)
				continue
			}
			gotMatcher, _ := m["matcher"].(string)
			if gotMatcher != matcher {
				groups = append(groups, item)
				continue
			}
			list, ok := m["hooks"].([]any)
			if !ok {
				groups = append(groups, item)
				continue
			}
			// Preserve every unrelated hook entry even inside a mixed group.
			var kept []any
			for _, hookItem := range list {
				h, ok := hookItem.(map[string]any)
				if ok {
					if cmd, _ := h["command"].(string); brand.IsManagedHookCommand(cmd, b) {
						continue
					}
				}
				kept = append(kept, hookItem)
			}
			if len(kept) > 0 {
				m["hooks"] = kept
				groups = append(groups, m)
			}
		}
	}
	entry := map[string]any{
		"hooks": []any{
			map[string]any{
				"type":    "command",
				"command": command,
				"timeout": timeout,
			},
		},
	}
	if matcher != "" {
		entry["matcher"] = matcher
	}
	hooksMap[event] = append(groups, entry)
}

func mergeCursorEvent(hooksMap map[string]any, event, command string, b brand.Meta) {
	var entries []any
	if existing, ok := hooksMap[event].([]any); ok {
		for _, item := range existing {
			if m, ok := item.(map[string]any); ok {
				if cmd, _ := m["command"].(string); brand.IsManagedHookCommand(cmd, b) {
					continue
				}
			}
			entries = append(entries, item)
		}
	}
	entries = append(entries, map[string]any{"command": command})
	hooksMap[event] = entries
}

func ensureMap(parent map[string]any, key string) map[string]any {
	if existing, ok := parent[key].(map[string]any); ok {
		return existing
	}
	m := map[string]any{}
	parent[key] = m
	return m
}

func readJSONMap(path string) (map[string]any, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return map[string]any{}, nil
		}
		return nil, err
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return map[string]any{}, nil
	}
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil {
		return nil, fmt.Errorf("refusing to overwrite invalid JSON in %s: %w", path, err)
	}
	if doc == nil {
		return nil, fmt.Errorf("expected JSON object in %s", path)
	}
	return doc, nil
}

func resolveWriteTarget(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return path, nil
		}
		return "", err
	}
	if info.Mode()&os.ModeSymlink == 0 {
		return path, nil
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", fmt.Errorf("refusing to overwrite broken symlink %s: %w", path, err)
	}
	return resolved, nil
}

func writeJSONAtomic(path string, doc map[string]any) error {
	target, err := resolveWriteTarget(path)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(filepath.Dir(target), ".tmp-init-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func installBinaryAtomic(src, dst string) error {
	srcAbs, err := filepath.Abs(src)
	if err != nil {
		return err
	}
	dstAbs, err := filepath.Abs(dst)
	if err != nil {
		return err
	}
	if srcAbs == dstAbs {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(dstAbs), 0o755); err != nil {
		return err
	}
	in, err := os.Open(srcAbs)
	if err != nil {
		return fmt.Errorf("open source binary %s: %w", srcAbs, err)
	}
	defer in.Close()

	tmp, err := os.CreateTemp(filepath.Dir(dstAbs), ".tmp-bin-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := io.Copy(tmp, in); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o755); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dstAbs); err != nil {
		return err
	}
	cleanup = false
	return nil
}
