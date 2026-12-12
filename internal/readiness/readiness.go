// Package readiness implements the 8-pillar Factory Readiness audit and A-F
// scorecard for any repository.
package readiness

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"github.com/lawzava/megapowers/internal/blueprint"
	"github.com/lawzava/megapowers/internal/brand"
)

// Pillar represents one of the 8 Factory Readiness audit dimensions.
type Pillar struct {
	Optional    bool    `json:"optional,omitempty"`
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Status      string  `json:"status"` // pass, warn, fail
	Score       float64 `json:"score"`
	MaxScore    float64 `json:"max_score"`
	Detail      string  `json:"detail"`
	Remediation string  `json:"remediation,omitempty"`
}

// Report is the complete A-F Factory Readiness scorecard.
type Report struct {
	ProjectSignals int      `json:"project_signals"`
	ProjectTotal   int      `json:"project_total"`
	ChecksRun      bool     `json:"checks_run"`
	StrictOK       bool     `json:"strict_ok"`
	Repo           string   `json:"repo"`
	Grade          string   `json:"grade"`
	Score          int      `json:"score"`
	Max            int      `json:"max"`
	Pillars        []Pillar `json:"pillars"`
}

const maxPillarScore = 12.5

// Run executes the `ready` subcommand.
func Run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("ready", flag.ContinueOnError)
	fs.SetOutput(stderr)
	repo := fs.String("repo", ".", "repository root to audit")
	home := fs.String("home", "", "home directory for harness checks (defaults to user home)")
	asJSON := fs.Bool("json", false, "emit JSON scorecard")
	strict := fs.Bool("strict", false, "exit 1 for project warnings or missing signals, or an invalid blueprint; integration and absent blueprint are optional")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	homeDir := strings.TrimSpace(*home)
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}
	rep, err := Audit(*repo, homeDir)
	if err != nil {
		fmt.Fprintf(stderr, "ready: %v\n", err)
		return 1
	}
	if *asJSON {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(rep)
	} else {
		FormatText(stdout, rep)
	}
	if *strict && !rep.StrictOK {
		return 1
	}
	return 0
}

// Audit inspects repo and home across all 8 Factory Readiness pillars.
func Audit(repoDir, homeDir string) (Report, error) {
	if strings.TrimSpace(repoDir) == "" {
		repoDir = "."
	}
	absRepo, err := filepath.Abs(repoDir)
	if err != nil {
		return Report{}, err
	}
	info, err := os.Stat(absRepo)
	if err != nil || !info.IsDir() {
		return Report{}, fmt.Errorf("repository directory not accessible: %s", absRepo)
	}

	pillars := []Pillar{
		checkAgentMap(absRepo),
		checkBlueprint(absRepo),
		checkArchLint(absRepo),
		checkQualityGates(absRepo),
		checkCISecurity(absRepo),
		checkTestSuite(absRepo),
		checkHarnessGuardrails(homeDir),
		checkGitIsolation(absRepo),
	}
	var total float64
	signals, count := 0, 0
	strictOK := true
	for _, p := range pillars {
		total += p.Score
		switch p.ID {
		case "harness_guardrails":
			continue
		case "blueprint":
			if p.Status != "pass" && !p.Optional {
				strictOK = false
			}
		default:
			count++
			if p.Status == "pass" {
				signals++
			}
		}
	}
	score := int(total + 0.5)
	return Report{
		ProjectSignals: signals, ProjectTotal: count, StrictOK: strictOK && signals == count,
		Repo:    absRepo,
		Grade:   gradeFor(score),
		Score:   score,
		Max:     100,
		Pillars: pillars,
	}, nil
}

// FormatText renders the scorecard in a compact terminal layout.
func FormatText(w io.Writer, rep Report) {
	b := brand.Current()
	fmt.Fprintf(w, "Repository: %s\nProject signals: %d/%d. Tests, builds and CI not run.\n", rep.Repo, rep.ProjectSignals, rep.ProjectTotal)
	for _, p := range rep.Pillars {
		if p.ID == "harness_guardrails" || p.ID == "blueprint" {
			continue
		}
		tag := strings.ToUpper(p.Status)
		if p.Status == "pass" {
			tag = "FOUND"
		} else if p.Status == "fail" {
			tag = "MISSING"
		}
		fmt.Fprintf(w, "  [%-4s] %-24s %s\n", tag, p.Name, p.Detail)
		if p.Remediation != "" {
			fmt.Fprintf(w, "         fix: %s\n", p.Remediation)
		}
	}
	for _, p := range rep.Pillars {
		switch p.ID {
		case "blueprint":
			fmt.Fprintf(w, "Project policy (optional): %s\n", p.Detail)
		case "harness_guardrails":
			fmt.Fprintf(w, "Local integration (optional, live behavior unverified): %s\n", p.Detail)
		default:
			continue
		}
		if p.Remediation != "" {
			fmt.Fprintf(w, "  %s\n", p.Remediation)
		}
	}
	fmt.Fprintf(w, "%s Factory Readiness: Grade %s (%d/%d) (legacy structural score includes optional setup, not test results)\n", b.DisplayName, rep.Grade, rep.Score, rep.Max)
}

func gradeFor(score int) string {
	switch {
	case score >= 90:
		return "A"
	case score >= 80:
		return "B"
	case score >= 70:
		return "C"
	case score >= 60:
		return "D"
	default:
		return "F"
	}
}

func checkAgentMap(repo string) Pillar {
	p := Pillar{ID: "agent_map", Name: "Agent Map", MaxScore: maxPillarScore}
	for _, name := range []string{"AGENTS.md", "CLAUDE.md"} {
		data, err := os.ReadFile(filepath.Join(repo, name))
		if err != nil {
			continue
		}
		lines := countNonEmptyOrTotalLines(string(data))
		if lines == 0 {
			p.Status = "fail"
			p.Detail = name + " is empty"
			p.Remediation = "Add a concise (<120 line) " + name + " with commands, boundaries, and verification rules."
			return p
		}
		if lines <= 150 {
			p.Status = "pass"
			p.Score = maxPillarScore
			p.Detail = fmt.Sprintf("%s present (%d lines, concise)", name, lines)
			return p
		}
		p.Status = "warn"
		p.Score = maxPillarScore / 2
		p.Detail = fmt.Sprintf("%s present (%d lines; >150 lines adds always-on token drag)", name, lines)
		p.Remediation = "Trim " + name + " to <=120 lines and move deep specs into linked docs/."
		return p
	}
	p.Status = "fail"
	p.Detail = "no AGENTS.md or CLAUDE.md found"
	p.Remediation = "Create a concise (<120 line) AGENTS.md map of commands, architecture, and verification gates."
	return p
}

func checkBlueprint(repo string) Pillar {
	p := Pillar{ID: "blueprint", Name: "Delivery Blueprint", MaxScore: maxPillarScore}
	path := filepath.Join(repo, "blueprint.json")
	if _, err := os.Lstat(path); err != nil {
		p.Status = "fail"
		p.Optional = errors.Is(err, os.ErrNotExist)
		p.Detail = "cannot inspect blueprint.json: " + err.Error()
		if p.Optional {
			p.Detail = "no blueprint.json; built-in classifier defaults are not project policy"
		}
		return p
	}
	bp, err := blueprint.LoadBlueprint(path)
	if err != nil {
		p.Status = "fail"
		p.Detail = fmt.Sprintf("blueprint.json invalid JSON: %v", err)
		p.Remediation = "Fix blueprint.json syntax and validate with `" + brand.Current().CLI + " blueprint -validate`."
		return p
	}
	if err := blueprint.Validate(bp); err != nil {
		p.Status = "fail"
		p.Detail = fmt.Sprintf("blueprint.json validation failed: %v", err)
		p.Remediation = "Fix blueprint.json schema errors and re-run `" + brand.Current().CLI + " blueprint -validate`."
		return p
	}
	p.Status = "pass"
	p.Score = maxPillarScore
	p.Detail = "blueprint.json passed schema validation"
	return p
}

func checkArchLint(repo string) Pillar {
	p := Pillar{ID: "arch_lint", Name: "Arch & Lint Boundaries", MaxScore: maxPillarScore}
	seen := make(map[string]struct{})
	var found []string
	addIfRegular := func(fullPath, rel string) {
		info, err := os.Stat(fullPath)
		if err != nil || !info.Mode().IsRegular() {
			return
		}
		if _, ok := seen[rel]; ok {
			return
		}
		seen[rel] = struct{}{}
		found = append(found, rel)
	}

	// Probe known root candidates via direct Stat first (handles execute-only
	// root directories and symlinked roots), then enumerate root entries before
	// walking nested packages so deep sibling subtrees cannot exhaust the walk.
	for _, rel := range []string{
		".archlint.json",
		".golangci.yml",
		".golangci.yaml",
		"eslint.config.js",
		"eslint.config.mjs",
		"eslint.config.ts",
		".eslintrc.json",
		".eslintrc.yml",
		"biome.json",
		"ruff.toml",
		".ruff.toml",
		"clippy.toml",
		"scripts/validate.sh",
	} {
		addIfRegular(filepath.Join(repo, filepath.FromSlash(rel)), rel)
	}
	if rootEntries, err := os.ReadDir(repo); err == nil {
		for _, e := range rootEntries {
			if isArchOrLintFilename(e.Name()) {
				addIfRegular(filepath.Join(repo, e.Name()), e.Name())
			}
		}
	}

	walkRoot := repo
	if resolved, err := filepath.EvalSymlinks(repo); err == nil {
		walkRoot = resolved
	}
	visited := 0
	_ = filepath.WalkDir(walkRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, relErr := filepath.Rel(walkRoot, path)
		if relErr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		if d.IsDir() {
			if rel == "." {
				return nil
			}
			name := d.Name()
			if strings.HasPrefix(name, ".") {
				return filepath.SkipDir
			}
			switch name {
			case "node_modules", "vendor", "dist", "build", "target", "__pycache__", "testdata":
				return filepath.SkipDir
			}
			if strings.Count(rel, "/") >= 2 {
				return filepath.SkipDir
			}
			return nil
		}
		visited++
		if visited > 5000 {
			return fs.SkipAll
		}
		if isArchOrLintFilename(d.Name()) {
			addIfRegular(path, rel)
		}
		return nil
	})
	if len(found) > 0 {
		sort.Slice(found, func(i, j int) bool {
			di := strings.Count(found[i], "/")
			dj := strings.Count(found[j], "/")
			if di != dj {
				return di < dj
			}
			return found[i] < found[j]
		})
		summary := strings.Join(found, ", ")
		if len(found) > 3 {
			summary = fmt.Sprintf("%s (+%d more)", strings.Join(found[:3], ", "), len(found)-3)
		}
		p.Status = "pass"
		p.Score = maxPillarScore
		p.Detail = "found " + summary
		return p
	}
	p.Status = "fail"
	p.Detail = "no architecture or linter configuration detected"
	p.Remediation = "Add .archlint.json or a repo linter config (eslint, biome, golangci-lint, ruff)."
	return p
}

func isArchOrLintFilename(name string) bool {
	lower := strings.ToLower(name)
	switch lower {
	case ".archlint.json",
		".golangci.yml",
		".golangci.yaml",
		".eslintrc",
		".eslintrc.js",
		".eslintrc.cjs",
		".eslintrc.json",
		".eslintrc.yml",
		".eslintrc.yaml",
		"biome.json",
		"biome.jsonc",
		"ruff.toml",
		".ruff.toml",
		"clippy.toml":
		return true
	}
	if strings.HasPrefix(lower, "eslint.config.") {
		for _, ext := range []string{".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"} {
			if strings.HasSuffix(lower, ext) {
				return true
			}
		}
	}
	return false
}

func checkQualityGates(repo string) Pillar {
	p := Pillar{ID: "quality_gates", Name: "Deterministic Gates", MaxScore: maxPillarScore}
	candidates := []string{
		"scripts/validate.sh",
		"Makefile",
		"justfile",
		"package.json",
		"go.mod",
		"Cargo.toml",
		"pyproject.toml",
		"pom.xml",
		"build.gradle",
		"build.gradle.kts",
	}
	var found []string
	for _, rel := range candidates {
		if info, err := os.Stat(filepath.Join(repo, filepath.FromSlash(rel))); err == nil && info.Mode().IsRegular() {
			found = append(found, rel)
		}
	}
	if len(found) > 0 {
		p.Status = "pass"
		p.Score = maxPillarScore
		p.Detail = "candidate files: " + strings.Join(found, ", ") + "; confirm the validation command before relying on it"
		return p
	}
	p.Status = "fail"
	p.Detail = "no standard build/test entrypoint found"
	p.Remediation = "Add a single canonical validation command (Makefile, scripts/validate.sh, or package.json scripts)."
	return p
}

func checkCISecurity(repo string) Pillar {
	p := Pillar{ID: "ci_security", Name: "CI & Security Hygiene", MaxScore: maxPillarScore}
	hasCI := false
	if entries, err := os.ReadDir(filepath.Join(repo, ".github", "workflows")); err == nil {
		for _, e := range entries {
			if !e.IsDir() && (strings.HasSuffix(e.Name(), ".yml") || strings.HasSuffix(e.Name(), ".yaml")) {
				hasCI = true
				break
			}
		}
	}
	for _, name := range []string{".gitlab-ci.yml", "Jenkinsfile", ".circleci/config.yml", "azure-pipelines.yml"} {
		if info, err := os.Stat(filepath.Join(repo, name)); err == nil && info.Mode().IsRegular() {
			hasCI = true
			break
		}
	}
	_, ignoreErr := os.Stat(filepath.Join(repo, ".gitignore"))
	hasIgnore := ignoreErr == nil

	switch {
	case hasCI && hasIgnore:
		p.Status = "pass"
		p.Score = maxPillarScore
		p.Detail = "CI workflow and .gitignore present"
	case hasCI || hasIgnore:
		p.Status = "warn"
		p.Score = maxPillarScore / 2
		if !hasCI {
			p.Detail = ".gitignore present, no CI workflow found"
			p.Remediation = "Configure your CI provider to run the project's lint and test commands on changes."
		} else {
			p.Detail = "CI workflow present, .gitignore missing"
			p.Remediation = "Add .gitignore to prevent secret and scratch leaks."
		}
	default:
		p.Status = "fail"
		p.Detail = "no CI workflow or .gitignore found"
		p.Remediation = "Add .gitignore and a CI workflow for this project's validation command."
	}
	return p
}

func checkTestSuite(repo string) Pillar {
	p := Pillar{ID: "test_suite", Name: "Automated Test Suite", MaxScore: maxPillarScore}
	visited := 0
	found := ""
	_ = filepath.WalkDir(repo, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "node_modules", "vendor", "dist", "build", "target", ".venv", "__pycache__":
				return filepath.SkipDir
			}
			return nil
		}
		visited++
		if visited > 5000 {
			return fs.SkipAll
		}
		name := strings.ToLower(d.Name())
		if strings.HasPrefix(name, ".") {
			return nil
		}
		if isTestFilename(name) || strings.HasSuffix(d.Name(), "Test.java") || strings.HasSuffix(d.Name(), "Test.kt") {
			rel, relErr := filepath.Rel(repo, path)
			if relErr == nil {
				found = filepath.ToSlash(rel)
			} else {
				found = d.Name()
			}
			return fs.SkipAll
		}
		return nil
	})
	if found != "" {
		p.Status = "pass"
		p.Score = maxPillarScore
		p.Detail = "test filename found (e.g. " + found + "); contents not checked"
		return p
	}
	p.Status = "fail"
	p.Detail = "no test files detected"
	p.Remediation = "Add automated tests (*_test.go, *.test.*, *.spec.*, or test_*.py) so verification has a real oracle."
	return p
}

func checkHarnessGuardrails(homeDir string) Pillar {
	b := brand.Current()
	p := Pillar{ID: "harness_guardrails", Name: "Enforcement Guardrails", MaxScore: maxPillarScore}
	if strings.TrimSpace(homeDir) == "" {
		p.Status = "fail"
		p.Detail = "home directory unavailable"
		p.Remediation = "Use --home to inspect a local installation."
		return p
	}
	binPath := brand.CLIBinaryPath(homeDir)
	binOK := false
	if info, err := os.Stat(binPath); err == nil && !info.IsDir() {
		binOK = true
	}
	var configured []string
	for _, h := range []struct {
		name string
		path string
	}{
		{name: "claude", path: filepath.Join(homeDir, ".claude", "settings.json")},
		{name: "codex", path: filepath.Join(homeDir, ".codex", "hooks.json")},
		{name: "cursor", path: filepath.Join(homeDir, ".cursor", "hooks.json")},
	} {
		data, err := os.ReadFile(h.path)
		if err != nil {
			continue
		}
		var doc map[string]any
		if err := json.Unmarshal(data, &doc); err != nil {
			continue
		}
		if h.name == "claude" && doc["disableAllHooks"] == true {
			continue
		}
		if hasManagedHookInDoc(doc["hooks"], b) || (h.name == "claude" && brand.ClaudeCompanionEnabled(doc, b)) {
			configured = append(configured, h.name)
		}
	}
	openCodeOK := false
	ocPath := filepath.Join(homeDir, ".config", "opencode", "opencode.json")
	if data, err := os.ReadFile(ocPath); err == nil {
		var doc map[string]any
		if json.Unmarshal(data, &doc) == nil {
			if s := brand.InspectOpenCode(doc, b); !s.Disabled && !s.Invalid && !s.NPM && (s.Registered || brand.OpenCodeLocalPluginPath(homeDir, b) != "") {
				openCodeOK = true
			}
		}
	} else if errors.Is(err, os.ErrNotExist) && brand.OpenCodeLocalPluginPath(homeDir, b) != "" {
		openCodeOK = true
	}
	if openCodeOK {
		configured = append(configured, "opencode")
	}
	if data, err := os.ReadFile(filepath.Join(homeDir, ".gemini", "config", "hooks.json")); err == nil {
		var doc map[string]any
		if json.Unmarshal(data, &doc) == nil {
			if summary := brand.InspectAntigravityHooks(doc, b); summary.Complete && allHookBinariesExecutable(summary.Commands) {
				configured = append(configured, "antigravity")
			}
		}
	}

	switch {
	case binOK && len(configured) > 0:
		p.Status = "pass"
		p.Score = maxPillarScore
		p.Detail = fmt.Sprintf("binary and configuration found (%s)", strings.Join(configured, ", "))
	case binOK || len(configured) > 0:
		p.Status = "warn"
		p.Score = maxPillarScore / 2
		if !binOK {
			p.Detail = fmt.Sprintf("hooks configured (%s), binary missing at %s", strings.Join(configured, ", "), binPath)
		} else {
			p.Detail = "binary found, no recognized harness configuration"
		}
		p.Remediation = "Inspect `" + b.CLI + " doctor` before changing settings."
	default:
		p.Status = "fail"
		p.Detail = "no local enforcement binary or harness hooks detected"
		p.Remediation = "If wanted, preview one host with `" + b.CLI + " init --harness <host> --dry-run`."
	}
	return p
}

func checkGitIsolation(repo string) Pillar {
	p := Pillar{ID: "git_isolation", Name: "Git & Worktree Readiness", MaxScore: maxPillarScore}
	if err := exec.Command("git", "-C", repo, "rev-parse", "--is-inside-work-tree").Run(); err != nil {
		p.Status = "fail"
		p.Detail = "not a Git worktree"
		p.Remediation = "Initialize Git (`git init`) so worktree isolation, diffs, and scope checks work."
		return p
	}
	if err := exec.Command("git", "-C", repo, "rev-parse", "--verify", "HEAD").Run(); err != nil {
		p.Status = "warn"
		p.Score = maxPillarScore / 2
		p.Detail = "Git initialized, no initial commit yet"
		p.Remediation = "Create an initial commit so diff baselines and worktrees work."
		return p
	}
	p.Status = "pass"
	p.Score = maxPillarScore
	p.Detail = "Git worktree ready with committed HEAD"
	return p
}

func allHookBinariesExecutable(cmds []string) bool {
	if len(cmds) == 0 {
		return false
	}
	for _, cmd := range cmds {
		exe, _ := brand.ParseCommandHead(cmd)
		if exe == "" || !filepath.IsAbs(exe) {
			return false
		}
		info, err := os.Stat(exe)
		if err != nil || !info.Mode().IsRegular() {
			return false
		}
		if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
			return false
		}
	}
	return true
}

func hasManagedHookInDoc(v any, b brand.Meta) bool {
	switch x := v.(type) {
	case map[string]any:
		if cmd, ok := x["command"].(string); ok && brand.IsManagedHookCommand(cmd, b) {
			return true
		}
		for _, val := range x {
			if hasManagedHookInDoc(val, b) {
				return true
			}
		}
	case []any:
		for _, item := range x {
			if hasManagedHookInDoc(item, b) {
				return true
			}
		}
	}
	return false
}

func isTestFilename(name string) bool {
	if strings.HasSuffix(name, "_test.go") || strings.HasSuffix(name, "_test.py") || strings.HasSuffix(name, "_spec.rb") || strings.HasSuffix(name, "_test.rs") {
		return true
	}
	if strings.HasPrefix(name, "test_") && strings.HasSuffix(name, ".py") {
		return true
	}
	for _, ext := range []string{".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"} {
		if strings.HasSuffix(name, ".test"+ext) || strings.HasSuffix(name, ".spec"+ext) {
			return true
		}
	}
	return false
}

func countNonEmptyOrTotalLines(s string) int {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return 0
	}
	return strings.Count(trimmed, "\n") + 1
}
