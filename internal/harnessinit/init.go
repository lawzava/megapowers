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
	"slices"
	"strings"

	"github.com/lawzava/megapowers/internal/brand"
	"github.com/lawzava/megapowers/internal/doctor"
	"github.com/lawzava/megapowers/internal/readiness"
	"github.com/lawzava/megapowers/internal/strictjson"
)

// Result summarizes what init detected and installed.
type Result struct {
	Brand          string            `json:"brand"`
	DryRun         bool              `json:"dry_run"`
	BinaryOnly     bool              `json:"binary_only,omitempty"`
	Mode           string            `json:"mode"`
	EffectiveModes map[string]string `json:"effective_modes"`
	LiveVerified   bool              `json:"live_verified"`
	Undo           bool              `json:"undo,omitempty"`
	Error          string            `json:"error,omitempty"`
	BinaryPath     string            `json:"binary_path"`
	Harnesses      []string          `json:"harnesses"`
	Actions        []string          `json:"actions"`
	Doctor         *doctor.Report    `json:"doctor,omitempty"`
	Readiness      *readiness.Report `json:"readiness,omitempty"`
}

// Options configures Init.
type Options struct {
	Home            string
	Repo            string
	BinDir          string
	SourceBin       string
	Harnesses       []string // empty = auto-detect
	Mode            string   // ask (default), block, advisory
	BinaryOnly      bool     // install binary only (e.g. for megapowers-factory companion users)
	DryRun          bool
	Undo            bool
	OpenCodePackage string
	RunDoctor       bool
	RunReady        bool
}

// Run executes the `init` subcommand.
func Run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	fs.SetOutput(stderr)
	harnessFlag := fs.String("harness", "auto", "harnesses to configure: auto or comma-separated claude,codex,opencode,cursor,antigravity")
	mode := fs.String("mode", "ask", "requested mode: ask, block, or advisory (Codex ask means pre-tool-use block, stop advisory)")
	pkg := fs.String("opencode-package", "", "trusted local OpenCode package directory (required for new registrations)")
	undo := fs.Bool("undo", false, "remove only managed registrations for explicit --harness targets; preview with --dry-run; keep binary and data")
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

	if fs.NArg() != 0 {
		fmt.Fprintf(stderr, "init: unexpected argument %q; use --harness <host> and --undo for removal\n", fs.Arg(0))
		return 2
	}
	opts := Options{
		Undo: *undo, OpenCodePackage: *pkg,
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
		res.Error = err.Error()
	}
	if *asJSON {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(res)
	} else if len(res.Actions) > 0 || err == nil {
		FormatText(stdout, res)
	}
	if err != nil {
		return 1
	}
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
	if opts.Undo && (!explicitHarnesses || opts.BinaryOnly || opts.OpenCodePackage != "") {
		return Result{}, errors.New("--undo requires explicit --harness targets and cannot use --binary-only or --opencode-package")
	}
	if opts.OpenCodePackage != "" {
		if opts.BinaryOnly || explicitHarnesses && !slices.Contains(opts.Harnesses, "opencode") {
			return Result{}, errors.New("--opencode-package requires an OpenCode target and cannot use --binary-only")
		}
		if !explicitHarnesses {
			opts.Harnesses = []string{"opencode"}
			explicitHarnesses = true
		}
	}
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
		Undo: opts.Undo, EffectiveModes: make(map[string]string),
		Brand:      b.Slug,
		DryRun:     opts.DryRun,
		BinaryOnly: opts.BinaryOnly,
		Mode:       opts.Mode,
		BinaryPath: targetBin,
		Harnesses:  harnesses,
	}

	if opts.OpenCodePackage != "" {
		pkg, err := filepath.Abs(opts.OpenCodePackage)
		if err != nil || !brand.ValidOpenCodePackage(pkg, b) {
			return res, fmt.Errorf("--opencode-package: expected a local %s directory with a readable server entrypoint: %s", b.OpenCodePackage, opts.OpenCodePackage)
		}
		opts.OpenCodePackage = pkg
	}
	if !opts.Undo {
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
	}

	// 2. Configure each detected harness idempotently using absolute binary path.
	if opts.BinaryOnly {
		res.Actions = append(res.Actions, "binary-only mode: skipped harness hook configuration")
	} else {
		for _, h := range harnesses {
			var action, mode string
			var err error
			if h == "opencode" {
				action, mode, err = configureOpenCode(opts, b)
			} else {
				action, mode, err = configureHooks(h, opts, targetBin, b)
			}
			if err != nil {
				return res, fmt.Errorf("configure %s: %w", h, err)
			}
			if !opts.Undo {
				res.EffectiveModes[h] = mode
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
	fmt.Fprintln(w, "  Configuration only. Live behavior not verified.")
	for _, host := range res.Harnesses {
		if m, ok := res.EffectiveModes[host]; ok {
			fmt.Fprintf(w, "  %s: %s\n", host, m)
		}
	}
	if res.Undo {
		fmt.Fprintln(w, "  Binary and user data retained.")
	}
	if res.DryRun {
		fmt.Fprintln(w, "  Diagnostics below describe current files, not planned changes.")
	}
	if res.Error != "" {
		fmt.Fprintln(w, "  Partial progress only. Earlier changes were not rolled back.")
	}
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
	if err := strictjson.Decode(data, new(json.RawMessage)); err != nil {
		return nil, fmt.Errorf("refusing to overwrite invalid JSON in %s: %w", path, err)
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if err := decoder.Decode(&doc); err != nil {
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
