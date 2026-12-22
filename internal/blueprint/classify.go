// Command classify validates a portable blueprint.json and assigns a risk tier
// to a diff with strict Tier 2 > Tier 1 > Tier 0 max-across-diff precedence.
//
// Usage:
//
//	go run ./extras/blueprint -blueprint blueprint.json -lines 12 docs/a.md AGENTS.md
//	git diff --no-renames --name-only -z main...HEAD | go run ./extras/blueprint -lines 40 -files-from0 -
//	git diff --name-status -z main...HEAD | go run ./extras/blueprint -lines 40 -name-status-z -
//	go run ./extras/blueprint -blueprint blueprint.json -validate
//
// It prints the result as JSON. Exit codes: 0 success, 1 invalid blueprint or
// diff, 2 usage error. It uses only the Go standard library.
package blueprint

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// MergePolicies lists the accepted merge_policy values in schema order.
var MergePolicies = []string{"never-auto-merge", "pr-ready-only", "owner-policy", "lawzava-rule"}

// DefaultMergePolicy applies when merge_policy is absent.
const DefaultMergePolicy = "never-auto-merge"

// DefaultTier0MaxLines applies when tier0_max_changed_lines is absent.
const DefaultTier0MaxLines = 100

// DefaultTier0Globs applies when tier0_mechanical_globs is absent.
var DefaultTier0Globs = []string{"docs/**", "**/*.md"}

// DefaultTier2Globs applies when tier2_deny_zone_globs is absent.
var DefaultTier2Globs = []string{
	"AGENTS.md",
	"CLAUDE.md",
	"blueprint.json",
	".archlint.json",
	".github/workflows/**",
	"**/hooks/**",
	"**/*secret*",
}

// floorTier2Globs are always Tier 2, whatever the blueprint says. A worker
// must not lower the tier of its own instructions, blueprint or CI.
var floorTier2Globs = []string{
	"**/AGENTS.md",
	"**/CLAUDE.md",
	"blueprint.json",
	".archlint.json",
	".github/workflows/**",
}

var (
	sandboxPreferred = []string{"bwrap", "container", "worktree"}
	sandboxFallback  = []string{"worktree", "none"}
	reviewStrategies = []string{"cross-vendor-if-available", "fresh-context-subagent"}
)

// RiskTiers is the risk_tiers section of a blueprint.
type RiskTiers struct {
	Tier0Globs       []string `json:"tier0_mechanical_globs,omitempty"`
	Tier0MaxLines    *int     `json:"tier0_max_changed_lines,omitempty"`
	Tier2Globs       []string `json:"tier2_deny_zone_globs,omitempty"`
	BarGuardAllTiers *bool    `json:"bar_guard_all_tiers,omitempty"`
}

// Sandbox is the sandbox section of a blueprint.
type Sandbox struct {
	Preferred string `json:"preferred"`
	Fallback  string `json:"fallback,omitempty"`
}

// Review is the review section of a blueprint.
type Review struct {
	Strategy string `json:"strategy,omitempty"`
	Model    string `json:"model,omitempty"`
	Effort   string `json:"effort,omitempty"`
	MaxTurns *int   `json:"max_turns,omitempty"`
}

// Blueprint holds the fields this tool checks. Other keys are ignored.
type Blueprint struct {
	Gates              json.RawMessage `json:"gates,omitempty"`
	VerificationScopes json.RawMessage `json:"verification_scopes,omitempty"`
	MergePolicy        string          `json:"merge_policy,omitempty"`
	Sandbox            *Sandbox        `json:"sandbox,omitempty"`
	Review             *Review         `json:"review,omitempty"`
	RiskTiers          RiskTiers       `json:"risk_tiers"`
}

// Result is the classification of one diff.
type Result struct {
	Tier     int      `json:"tier"`
	BarGuard bool     `json:"bar_guard"`
	Reasons  []string `json:"reasons"`
}

// LoadBlueprint reads and decodes a blueprint file.
func LoadBlueprint(file string) (Blueprint, error) {
	var bp Blueprint
	data, err := os.ReadFile(file)
	if err != nil {
		return bp, err
	}
	if err := json.Unmarshal(data, &bp); err != nil {
		return bp, fmt.Errorf("%s: %w", file, err)
	}
	return bp, nil
}

// testFileSamples are paths that a Tier 0 glob must not match.
var testFileSamples = []string{
	"foo_test.go", "pkg/foo_test.go", "src/foo_test.go",
	"a.test.ts", "pkg/a.test.js", "src/a.test.mjs",
	"a.spec.ts", "pkg/a.spec.js", "src/a.spec.mjs",
	"test_a.py", "pkg/test_a.py", "src/test_a.py",
	"tests/a.py", "pkg/tests/a.py", "src/tests/a.go",
	"__tests__/a.js", "pkg/__tests__/a.js", "src/__tests__/a.ts",
}

var testGlobMarkers = []string{"_test.", ".test.", ".spec.", "test_", "tests/", "__tests__"}

// Validate checks enums, numeric bounds, glob syntax and the rule that no
// Tier 0 glob may match test files.
func Validate(bp Blueprint) error {
	var errs []error
	if bp.VerificationScopes != nil {
		if err := validateVerificationScopes(bp); err != nil {
			errs = append(errs, fmt.Errorf("verification_scopes: %w", err))
		}
	}
	if bp.MergePolicy != "" && !slices.Contains(MergePolicies, bp.MergePolicy) {
		errs = append(errs, fmt.Errorf("merge_policy %q: want one of %v", bp.MergePolicy, MergePolicies))
	}
	if s := bp.Sandbox; s != nil {
		if !slices.Contains(sandboxPreferred, s.Preferred) {
			errs = append(errs, fmt.Errorf("sandbox.preferred %q: want one of %v", s.Preferred, sandboxPreferred))
		}
		if s.Fallback != "" && !slices.Contains(sandboxFallback, s.Fallback) {
			errs = append(errs, fmt.Errorf("sandbox.fallback %q: want one of %v", s.Fallback, sandboxFallback))
		}
	}
	if r := bp.Review; r != nil {
		if r.Strategy != "" && !slices.Contains(reviewStrategies, r.Strategy) {
			errs = append(errs, fmt.Errorf("review.strategy %q: want one of %v", r.Strategy, reviewStrategies))
		}
		if r.MaxTurns != nil && *r.MaxTurns < 1 {
			errs = append(errs, fmt.Errorf("review.max_turns %d: want at least 1", *r.MaxTurns))
		}
	}
	rt := bp.RiskTiers
	if rt.Tier0MaxLines != nil && *rt.Tier0MaxLines < 0 {
		errs = append(errs, fmt.Errorf("risk_tiers.tier0_max_changed_lines %d: want 0 or more", *rt.Tier0MaxLines))
	}
	if rt.BarGuardAllTiers != nil && !*rt.BarGuardAllTiers {
		errs = append(errs, errors.New("risk_tiers.bar_guard_all_tiers: must be true; every tier runs the bar guard"))
	}
	for _, g := range rt.Tier2Globs {
		if err := checkGlob(g); err != nil {
			errs = append(errs, fmt.Errorf("risk_tiers.tier2_deny_zone_globs: %w", err))
		}
	}
	for _, g := range rt.Tier0Globs {
		if err := checkGlob(g); err != nil {
			errs = append(errs, fmt.Errorf("risk_tiers.tier0_mechanical_globs: %w", err))
			continue
		}
		if hit := tier0TestHit(g); hit != "" {
			errs = append(errs, fmt.Errorf("risk_tiers.tier0_mechanical_globs %q matches test files (%s); test edits are never Tier 0", g, hit))
		}
	}
	return errors.Join(errs...)
}

var gateWord = regexp.MustCompile(`^[\w./:@%+=,-]+$`)

// SimpleGate is shared by the validator and receipt reader. An interpreter
// may run a named script, not inline source or an environment wrapper.
func SimpleGate(argv []string) bool {
	if len(argv) == 0 || strings.Contains(argv[0], "=") {
		return false
	}
	for _, word := range argv {
		if !gateWord.MatchString(word) {
			return false
		}
	}
	switch path.Base(argv[0]) {
	case "eval", "env", "sudo", "command", "exec", "timeout", "nice", "nohup", "time", "xargs", "pwsh", "powershell", "cmd":
		return false
	case "bash", "sh", "dash", "zsh", "ksh", "ash", "csh", "tcsh", "fish":
		return len(argv) > 1 && !strings.HasPrefix(argv[1], "-") && !strings.HasPrefix(argv[1], "+")
	}
	return true
}

func validateVerificationScopes(bp Blueprint) error {
	var gates map[string]json.RawMessage
	var scopes map[string][]string
	if json.Unmarshal(bp.Gates, &gates) != nil || json.Unmarshal(bp.VerificationScopes, &scopes) != nil || len(scopes) == 0 {
		return errors.New("provide a nonempty map of gate names to directory lists and matching gates")
	}
	for name, dirs := range scopes {
		var argv []string
		if strings.TrimSpace(name) == "" || json.Unmarshal(gates[name], &argv) != nil || len(argv) == 0 || strings.TrimSpace(argv[0]) == "" {
			return fmt.Errorf("%q needs a named argv gate", name)
		}
		if !SimpleGate(argv) {
			return fmt.Errorf("%q: use a direct command with simple argument words, no wrapper or inline shell", name)
		}
		if len(dirs) == 0 {
			return fmt.Errorf("%q has no directories", name)
		}
		for _, dir := range dirs {
			if dir == "" || strings.TrimSpace(dir) != dir || path.IsAbs(dir) || path.Clean(dir) != dir || dir == ".." || strings.HasPrefix(dir, "../") || strings.ContainsAny(dir, `*?[]{}!\:`) {
				return fmt.Errorf("%q: use a repository-relative directory or . instead of %q", name, dir)
			}
		}
	}
	return nil
}

func tier0TestHit(g string) string {
	lower := strings.ToLower(g)
	for _, m := range testGlobMarkers {
		if strings.Contains(lower, m) {
			return "contains " + m
		}
	}
	for _, s := range testFileSamples {
		if matchFold(g, s) {
			return "matches " + s
		}
	}
	return ""
}

func checkGlob(g string) error {
	if g == "" {
		return errors.New("empty glob")
	}
	if strings.HasPrefix(g, "/") {
		return fmt.Errorf("glob %q: must be repository-relative", g)
	}
	for _, seg := range strings.Split(g, "/") {
		if seg == "**" {
			continue
		}
		if _, err := path.Match(seg, "x"); err != nil {
			return fmt.Errorf("glob %q: %w", g, err)
		}
	}
	return nil
}

// IsTestFile reports whether a repository path names a test file or a file
// under a test directory.
func IsTestFile(name string) bool {
	segs := strings.Split(strings.ToLower(name), "/")
	base := segs[len(segs)-1]
	for _, dir := range segs[:len(segs)-1] {
		if dir == "tests" || dir == "__tests__" {
			return true
		}
	}
	return strings.Contains(base, "_test.") || strings.Contains(base, ".test.") ||
		strings.Contains(base, ".spec.") || strings.HasPrefix(base, "test_")
}

// MatchGlob reports whether a slash-separated path matches a glob. A "**"
// segment matches zero or more segments; a trailing "**" matches one or more,
// so "docs/**" matches files under docs/ but not "docs" itself. Other
// segments use path.Match.
func MatchGlob(pattern, name string) bool {
	return matchSegs(strings.Split(pattern, "/"), strings.Split(name, "/"))
}

func matchFold(pattern, name string) bool {
	return MatchGlob(strings.ToLower(pattern), strings.ToLower(name))
}

func matchSegs(p, n []string) bool {
	if len(p) == 0 {
		return len(n) == 0
	}
	if p[0] == "**" {
		if len(p) == 1 {
			return len(n) > 0
		}
		for i := 0; i <= len(n); i++ {
			if matchSegs(p[1:], n[i:]) {
				return true
			}
		}
		return false
	}
	if len(n) == 0 {
		return false
	}
	if ok, err := path.Match(p[0], n[0]); err != nil || !ok {
		return false
	}
	return matchSegs(p[1:], n[1:])
}

// normalizeTextPath prepares a path typed by a person (positional argument or
// -files-from line): it converts Windows separators to "/" and then rejects
// absolute paths and any ".." segment.
func normalizeTextPath(name string) (string, error) {
	conv := strings.ReplaceAll(name, `\`, "/")
	if len(conv) >= 2 && ((conv[0] >= 'A' && conv[0] <= 'Z') || (conv[0] >= 'a' && conv[0] <= 'z')) && conv[1] == ':' {
		return "", fmt.Errorf("path %q: must be repository-relative", name)
	}
	if _, err := normalizeGitPath(conv); err != nil {
		return "", err
	}
	return conv, nil
}

// normalizeGitPath checks a path that git reported (Classify, -files-from0,
// -name-status-z). A backslash is a literal filename character, so it stays.
func normalizeGitPath(name string) (string, error) {
	if strings.TrimSpace(name) == "" {
		return "", errors.New("empty path")
	}
	if strings.HasPrefix(name, "/") || filepath.IsAbs(name) {
		return "", fmt.Errorf("path %q: must be repository-relative", name)
	}
	for _, seg := range strings.Split(name, "/") {
		if seg == ".." {
			return "", fmt.Errorf("path %q: escapes the repository", name)
		}
	}
	clean := path.Clean(name)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", fmt.Errorf("path %q: escapes the repository", name)
	}
	return clean, nil
}

func anyMatch(globs []string, name string, fold bool) string {
	for _, g := range globs {
		if (fold && matchFold(g, name)) || (!fold && MatchGlob(g, name)) {
			return g
		}
	}
	return ""
}

// Classify assigns the highest tier any changed file requires:
//   - Tier 2 when any file matches a deny-zone glob or the built-in floor.
//     Deny-zone matching ignores case, so it errs toward Tier 2.
//   - Tier 0 when every file matches a Tier 0 glob, no file is a test file,
//     and changedLines is at most tier0_max_changed_lines.
//   - Tier 1 otherwise, including an empty diff.
//
// Every tier requires the bar guard.
func Classify(rt RiskTiers, files []string, changedLines int) (Result, error) {
	if changedLines < 0 {
		return Result{}, fmt.Errorf("changed lines %d: want 0 or more", changedLines)
	}
	if len(files) == 0 && changedLines > 0 {
		return Result{}, fmt.Errorf("changed lines %d with no files", changedLines)
	}
	tier0 := rt.Tier0Globs
	if tier0 == nil {
		tier0 = DefaultTier0Globs
	}
	tier2 := rt.Tier2Globs
	if tier2 == nil {
		tier2 = DefaultTier2Globs
	}
	maxLines := DefaultTier0MaxLines
	if rt.Tier0MaxLines != nil {
		maxLines = *rt.Tier0MaxLines
	}

	names := make([]string, 0, len(files))
	for _, f := range files {
		n, err := normalizeGitPath(f)
		if err != nil {
			return Result{}, err
		}
		names = append(names, n)
	}

	res := Result{Tier: 1, BarGuard: true}
	if len(names) == 0 {
		res.Reasons = []string{"empty diff: no evidence for Tier 0"}
		return res, nil
	}
	for _, n := range names {
		if g := anyMatch(tier2, n, true); g != "" {
			res.Reasons = append(res.Reasons, fmt.Sprintf("%s matches deny zone %q", n, g))
		} else if g := anyMatch(floorTier2Globs, n, true); g != "" {
			res.Reasons = append(res.Reasons, fmt.Sprintf("%s matches built-in deny zone %q", n, g))
		}
	}
	if len(res.Reasons) > 0 {
		res.Tier = 2
		return res, nil
	}
	for _, n := range names {
		switch {
		case IsTestFile(n):
			res.Reasons = append(res.Reasons, n+" is a test file")
		case anyMatch(tier0, n, false) == "":
			res.Reasons = append(res.Reasons, n+" matches no Tier 0 glob")
		}
	}
	if changedLines > maxLines {
		res.Reasons = append(res.Reasons, fmt.Sprintf("%d changed lines exceed Tier 0 cap %d", changedLines, maxLines))
	}
	if len(res.Reasons) > 0 {
		return res, nil
	}
	res.Tier = 0
	res.Reasons = []string{fmt.Sprintf("all %d files match Tier 0 globs within %d lines", len(names), maxLines)}
	return res, nil
}

func readFileList(r io.Reader) ([]string, error) {
	var files []string
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		if line := strings.TrimSpace(sc.Text()); line != "" {
			files = append(files, line)
		}
	}
	return files, sc.Err()
}

func readFileList0(r io.Reader) ([]string, error) {
	data, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	if len(data) == 0 {
		return nil, nil
	}
	parts := bytes.Split(data, []byte{0})
	if len(parts) > 0 && len(parts[len(parts)-1]) == 0 {
		parts = parts[:len(parts)-1]
	}
	var files []string
	for _, p := range parts {
		if len(p) > 0 {
			files = append(files, string(p))
		}
	}
	return files, nil
}

func isDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func readNameStatusZ(r io.Reader) ([]string, error) {
	data, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	if len(data) == 0 {
		return nil, nil
	}
	parts := bytes.Split(data, []byte{0})
	if len(parts) > 0 && len(parts[len(parts)-1]) == 0 {
		parts = parts[:len(parts)-1]
	}
	var files []string
	for i := 0; i < len(parts); {
		status := string(parts[i])
		if status == "" {
			return nil, errors.New("empty status token in git name-status -z input")
		}
		var wantPaths int
		switch status[0] {
		case 'R', 'C':
			if !isDigits(status[1:]) {
				return nil, fmt.Errorf("invalid git name-status token %q", status)
			}
			wantPaths = 2
		case 'A', 'D', 'M', 'T', 'U', 'X':
			if status[0] == 'M' {
				if !isDigits(status[1:]) {
					return nil, fmt.Errorf("invalid git name-status token %q", status)
				}
			} else if len(status) != 1 {
				return nil, fmt.Errorf("invalid git name-status token %q", status)
			}
			wantPaths = 1
		default:
			return nil, fmt.Errorf("invalid git name-status token %q", status)
		}
		if i+wantPaths >= len(parts) {
			return nil, fmt.Errorf("truncated git name-status -z record for %q", status)
		}
		for j := 1; j <= wantPaths; j++ {
			p := string(parts[i+j])
			if p == "" {
				return nil, fmt.Errorf("empty path in git name-status -z record for %q", status)
			}
			files = append(files, p)
		}
		i += 1 + wantPaths
	}
	return files, nil
}

func openInput(spec string, stdin io.Reader) (io.Reader, func(), error) {
	if spec == "-" {
		return stdin, func() {}, nil
	}
	f, err := os.Open(spec)
	if err != nil {
		return nil, nil, err
	}
	return f, func() { _ = f.Close() }, nil
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("classify", flag.ContinueOnError)
	fs.SetOutput(stderr)
	bpPath := fs.String("blueprint", "", "blueprint.json path (default ./blueprint.json when present, else built-in defaults)")
	lines := fs.Int("lines", 0, "total changed lines in the diff")
	filesFrom := fs.String("files-from", "", "read changed paths, one per line, from this file or - for stdin")
	filesFrom0 := fs.String("files-from0", "", "read NUL-delimited changed paths (git diff --no-renames --name-only -z) from this file or - for stdin")
	nameStatusZ := fs.String("name-status-z", "", "read NUL-delimited git diff --name-status -z output from this file or - for stdin")
	validateOnly := fs.Bool("validate", false, "validate the blueprint and exit")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	linesProvided := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "lines" {
			linesProvided = true
		}
	})
	inputFlags := 0
	for _, v := range []string{*filesFrom, *filesFrom0, *nameStatusZ} {
		if v != "" {
			inputFlags++
		}
	}
	if inputFlags > 1 {
		fmt.Fprintln(stderr, "classify: specify at most one of -files-from, -files-from0, or -name-status-z")
		return 2
	}

	var bp Blueprint
	file := *bpPath
	if file == "" {
		if _, err := os.Stat("blueprint.json"); err == nil {
			file = "blueprint.json"
		}
	}
	if file != "" {
		loaded, err := LoadBlueprint(file)
		if err != nil {
			fmt.Fprintln(stderr, "classify:", err)
			return 1
		}
		bp = loaded
	}
	if err := Validate(bp); err != nil {
		fmt.Fprintln(stderr, "classify: invalid blueprint:", err)
		return 1
	}
	if *validateOnly {
		fmt.Fprintln(stdout, "ok")
		return 0
	}

	var files []string
	for _, a := range fs.Args() {
		n, err := normalizeTextPath(a)
		if err != nil {
			fmt.Fprintln(stderr, "classify:", err)
			return 1
		}
		files = append(files, n)
	}
	var inputSpec string
	var readerFn func(io.Reader) ([]string, error)
	switch {
	case *filesFrom != "":
		inputSpec, readerFn = *filesFrom, readFileList
	case *filesFrom0 != "":
		inputSpec, readerFn = *filesFrom0, readFileList0
	case *nameStatusZ != "":
		inputSpec, readerFn = *nameStatusZ, readNameStatusZ
	}
	if inputSpec != "" {
		r, closeFn, err := openInput(inputSpec, stdin)
		if err != nil {
			fmt.Fprintln(stderr, "classify:", err)
			return 1
		}
		defer closeFn()
		more, err := readerFn(r)
		if err != nil {
			fmt.Fprintln(stderr, "classify:", err)
			return 1
		}
		for _, m := range more {
			if *filesFrom != "" {
				n, err := normalizeTextPath(m)
				if err != nil {
					fmt.Fprintln(stderr, "classify:", err)
					return 1
				}
				m = n
			}
			files = append(files, m)
		}
	}
	res, err := Classify(bp.RiskTiers, files, *lines)
	if err != nil {
		fmt.Fprintln(stderr, "classify:", err)
		return 1
	}
	if !linesProvided && len(files) > 0 && res.Tier == 0 {
		res.Tier = 1
		res.Reasons = []string{"-lines omitted: observed changed-line count required for Tier 0"}
	}
	out, _ := json.MarshalIndent(res, "", "  ")
	fmt.Fprintln(stdout, string(out))
	return 0
}

// Run executes the blueprint validation and risk-tier CLI against args and stdio.
func Run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	return run(args, stdin, stdout, stderr)
}
