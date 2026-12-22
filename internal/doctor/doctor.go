// Package doctor runs read-only diagnostics on the installed CLI binary,
// absolute-path harness hooks, repository blueprint, and local toolchain.
package doctor

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/lawzava/megapowers/internal/blueprint"
	"github.com/lawzava/megapowers/internal/brand"
)

// Check is one diagnostic line in a doctor report.
type Check struct {
	Name   string `json:"name"`
	Status string `json:"status"` // ok, warn, info
	Detail string `json:"detail"`
}

// Report aggregates all doctor checks.
type Report struct {
	LiveVerified bool    `json:"live_verified"`
	Brand        string  `json:"brand"`
	Home         string  `json:"home"`
	Repo         string  `json:"repo"`
	Warnings     int     `json:"warnings"`
	Checks       []Check `json:"checks"`
}

// Run executes the `doctor` subcommand. Exits 0 even with warnings so scripts
// and skills can read the full report; exits 2 on invalid flags.
func Run(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	fs.SetOutput(stderr)
	repo := fs.String("repo", ".", "repository root")
	home := fs.String("home", "", "home directory (defaults to user home)")
	asJSON := fs.Bool("json", false, "emit JSON report")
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
	rep := Inspect(*repo, homeDir)
	if *asJSON {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(rep)
		return 0
	}
	FormatText(stdout, rep)
	return 0
}

// Inspect gathers read-only diagnostics for repo and home.
func Inspect(repoDir, homeDir string) Report {
	b := brand.Current()
	if strings.TrimSpace(repoDir) == "" {
		repoDir = "."
	}
	absRepo, err := filepath.Abs(repoDir)
	if err == nil {
		repoDir = absRepo
	}
	rep := Report{Brand: b.Slug, Home: homeDir, Repo: repoDir}
	add := func(name, status, detail string) {
		if status == "warn" {
			rep.Warnings++
		}
		rep.Checks = append(rep.Checks, Check{Name: name, Status: status, Detail: detail})
	}

	// 1. Installed binary health.
	binPath := brand.CLIBinaryPath(homeDir)
	if info, err := os.Stat(binPath); err != nil {
		add("cli-binary", "warn", fmt.Sprintf("missing at %s (optional: `%s init --binary-only`)", binPath, b.CLI))
	} else if info.IsDir() {
		add("cli-binary", "warn", fmt.Sprintf("expected executable at %s, found directory", binPath))
	} else if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
		add("cli-binary", "warn", fmt.Sprintf("not executable: %s (inspect permissions or re-run `%s init --binary-only`)", binPath, b.CLI))
	} else {
		add("cli-binary", "ok", binPath)
	}

	// 2. Harness hook / plugin configs.
	checkJSONHookConfig(add, "claude-hooks", filepath.Join(homeDir, ".claude", "settings.json"), b, binPath)
	checkJSONHookConfig(add, "codex-hooks", filepath.Join(homeDir, ".codex", "hooks.json"), b, binPath)
	checkOpenCodeConfig(add, homeDir, filepath.Join(homeDir, ".config", "opencode", "opencode.json"), b)
	checkJSONHookConfig(add, "cursor-hooks", filepath.Join(homeDir, ".cursor", "hooks.json"), b, binPath)
	checkAntigravityHookConfig(add, "antigravity-hooks", filepath.Join(homeDir, ".gemini", "config", "hooks.json"), b, binPath)

	// 3. Repository blueprint.
	bpPath := filepath.Join(repoDir, "blueprint.json")
	if _, err := os.Stat(bpPath); err == nil {
		if bp, err := blueprint.LoadBlueprint(bpPath); err != nil {
			add("blueprint", "warn", fmt.Sprintf("invalid JSON in %s: %v", bpPath, err))
		} else if err := blueprint.Validate(bp); err != nil {
			add("blueprint", "warn", fmt.Sprintf("validation failed: %v", err))
		} else {
			add("blueprint", "ok", bpPath)
		}
	} else {
		add("blueprint", "info", "no blueprint.json in "+repoDir)
	}

	// 4. Local toolchain availability.
	var tools []string
	for _, tool := range []string{"git", "go", "node"} {
		if p, err := exec.LookPath(tool); err == nil {
			tools = append(tools, tool+"="+p)
		}
	}
	if runtime.GOOS == "linux" {
		if p, err := exec.LookPath("bwrap"); err == nil {
			tools = append(tools, "bwrap="+p)
		}
	}
	if len(tools) == 0 {
		add("toolchain", "warn", "git/go/node not found on PATH")
	} else {
		add("toolchain", "ok", strings.Join(tools, ", "))
	}

	return rep
}

// FormatText renders the doctor report as plain text.
func FormatText(w io.Writer, rep Report) {
	b := brand.Current()
	fmt.Fprintf(w, "%s doctor (%d warning(s))\n", b.CLI, rep.Warnings)
	fmt.Fprintln(w, "  Configuration and file checks only. Host loading and live enforcement not verified.")
	fmt.Fprintln(w, "  Check runtime activation after restart in the host's hooks or plugin status.")
	for _, c := range rep.Checks {
		tag := strings.ToUpper(c.Status)
		fmt.Fprintf(w, "  [%-4s] %-18s %s\n", tag, c.Name, c.Detail)
	}
}

func configuredFlags(commands []string) string {
	if modes := brand.HookModes(commands); modes != "" {
		return "; configured flags: " + modes
	}
	return ""
}

func checkJSONHookConfig(add func(string, string, string), name, path string, b brand.Meta, expectedBin string) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			add(name, "info", "not configured ("+path+" absent)")
			return
		}
		add(name, "warn", fmt.Sprintf("cannot read %s: %v", path, err))
		return
	}
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil {
		add(name, "warn", fmt.Sprintf("invalid JSON in %s: %v", path, err))
		return
	}
	if name == "claude-hooks" && doc["disableAllHooks"] == true {
		add(name, "info", "hooks disabled by disableAllHooks in "+path)
		return
	}
	commands := collectHookCommands(doc["hooks"])
	var brandCmds []string
	for _, cmd := range commands {
		if brand.IsManagedHookCommand(cmd, b) {
			brandCmds = append(brandCmds, cmd)
		}
	}
	if len(brandCmds) == 0 {
		if name == "claude-hooks" && brand.ClaudeCompanionEnabled(doc, b) {
			add(name, "ok", fmt.Sprintf("%s companion plugin enabled in %s; bundled flags: %s", b.CompanionPlugin, path, brand.CompanionModes))
			return
		}
		add(name, "info", "present without "+b.Slug+" hooks ("+path+")")
		return
	}
	var missing []string
	if name == "claude-hooks" {
		events, _ := doc["hooks"].(map[string]any)
		if hasReceiptHandler(events["PostToolUse"], b) && !hasReceiptHandler(events["PostToolUseFailure"], b) {
			add("claude-receipts", "warn", "missing PostToolUseFailure for Bash; a failed check may look verified. Preview the upgrade with `"+b.CLI+" init --harness claude --dry-run` using your current mode.")
		}
	}
	var relative []string
	for _, cmd := range brandCmds {
		exe, _ := brand.ParseCommandHead(cmd)
		if exe == "" {
			continue
		}
		if !filepath.IsAbs(exe) {
			relative = append(relative, exe)
			continue
		}
		if info, err := os.Stat(exe); err != nil || info.IsDir() {
			missing = append(missing, exe)
		}
	}
	switch {
	case len(missing) > 0:
		add(name, "warn", fmt.Sprintf("hook points to missing binary %s (check the path in %s; default install: `%s init --binary-only`)", missing[0], path, b.CLI))
	case len(relative) > 0:
		add(name, "warn", fmt.Sprintf("relative hook command %q risks exit 127 in GUI shells; update %s to use %s", relative[0], path, expectedBin))
	default:
		add(name, "ok", fmt.Sprintf("%d absolute-path hook(s) configured in %s%s", len(brandCmds), path, configuredFlags(brandCmds)))
	}
}

func checkAntigravityHookConfig(add func(string, string, string), name, path string, b brand.Meta, expectedBin string) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			add(name, "info", "not configured ("+path+" absent)")
			return
		}
		add(name, "warn", fmt.Sprintf("cannot read %s: %v", path, err))
		return
	}
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil {
		add(name, "warn", fmt.Sprintf("invalid JSON in %s: %v", path, err))
		return
	}
	summary := brand.InspectAntigravityHooks(doc, b)
	if summary.MalformedShape {
		add(name, "warn", fmt.Sprintf("malformed %s hook shape in %s (SessionStart/Stop must be flat; PreToolUse/PostToolUse must use matcher+hooks; run `%s init --harness antigravity`)", b.Slug, path, b.CLI))
		return
	}
	if len(summary.Commands) == 0 {
		add(name, "info", "present without "+b.Slug+" hooks ("+path+")")
		return
	}
	var missing []string
	var notExec []string
	var relative []string
	for _, cmd := range summary.Commands {
		exe, _ := brand.ParseCommandHead(cmd)
		if exe == "" {
			continue
		}
		if !filepath.IsAbs(exe) {
			relative = append(relative, exe)
			continue
		}
		info, err := os.Stat(exe)
		if err != nil || !info.Mode().IsRegular() {
			missing = append(missing, exe)
			continue
		}
		if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
			notExec = append(notExec, exe)
		}
	}
	var missingEvents []string
	if !summary.Events["SessionStart"] {
		missingEvents = append(missingEvents, "SessionStart")
	}
	if !summary.HasPreShell {
		missingEvents = append(missingEvents, "PreToolUse(run_command)")
	}
	if !summary.HasPreEdit {
		missingEvents = append(missingEvents, "PreToolUse(edit)")
	}
	if !summary.HasPostShell {
		missingEvents = append(missingEvents, "PostToolUse(run_command)")
	}
	if !summary.HasPostEdit {
		missingEvents = append(missingEvents, "PostToolUse(edit)")
	}
	if !summary.Events["Stop"] {
		missingEvents = append(missingEvents, "Stop")
	}
	switch {
	case len(missing) > 0:
		add(name, "warn", fmt.Sprintf("hook points to missing binary %s (run `%s init --harness antigravity`)", missing[0], b.CLI))
	case len(notExec) > 0:
		add(name, "warn", fmt.Sprintf("hook binary not executable: %s (chmod +x or re-run `%s init --harness antigravity`)", notExec[0], b.CLI))
	case len(relative) > 0:
		add(name, "warn", fmt.Sprintf("relative hook command %q risks exit 127 in GUI shells; re-run `%s init --harness antigravity` for %s", relative[0], b.CLI, expectedBin))
	case !summary.Complete:
		add(name, "warn", fmt.Sprintf("partial hooks in %s (missing %s; run `%s init --harness antigravity`)", path, strings.Join(missingEvents, ", "), b.CLI))
	default:
		add(name, "ok", fmt.Sprintf("%d absolute-path hook(s) configured in %s%s", len(summary.Commands), path, configuredFlags(summary.Commands)))
	}
}

func checkOpenCodeConfig(add func(string, string, string), homeDir, path string, b brand.Meta) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if localPlugin := brand.OpenCodeLocalPluginPath(homeDir, b); localPlugin != "" {
				add("opencode-plugin", "ok", "local plugin discovered at "+localPlugin)
				return
			}
			add("opencode-plugin", "info", "not configured ("+path+" absent); "+openCodeHint(b))
			return
		}
		add("opencode-plugin", "warn", fmt.Sprintf("cannot read %s: %v", path, err))
		return
	}
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil {
		add("opencode-plugin", "warn", fmt.Sprintf("invalid JSON in %s: %v", path, err))
		return
	}
	s := brand.InspectOpenCode(doc, b)
	if s.Disabled {
		detail := b.OpenCodePackage + " disabled in " + path
		if s.NPM {
			detail += "; " + brand.OpenCodeNPMHint(path, b)
		}
		add("opencode-plugin", "info", detail)
		return
	}
	if s.Invalid {
		add("opencode-plugin", "warn", "review duplicate registrations or invalid options in "+path)
		return
	}
	if s.NPM {
		add("opencode-plugin", "info", brand.OpenCodeNPMHint(path, b))
		return
	}
	if s.Registered {
		add("opencode-plugin", "ok", b.OpenCodePackage+" registered in "+path+" (mode: "+s.Mode+"; load not tested)")
		return
	}
	if localPlugin := brand.OpenCodeLocalPluginPath(homeDir, b); localPlugin != "" {
		add("opencode-plugin", "ok", "local plugin discovered at "+localPlugin)
		return
	}
	if s.Legacy {
		add("opencode-plugin", "warn", "check wrapper or unresolved local package in "+path+"; verify the checkout path and server entrypoint before adding another registration")
		return
	}
	add("opencode-plugin", "info", "present without "+b.OpenCodePackage+" ("+path+"); "+openCodeHint(b))
}

func openCodeHint(b brand.Meta) string {
	return "optional: `" + b.CLI + " init --dry-run --harness opencode --opencode-package /absolute/path/to/packages/" + b.OpenCodePackage + "`"
}

func hasReceiptHandler(event any, b brand.Meta) bool {
	groups, _ := event.([]any)
	for _, g := range groups {
		group, _ := g.(map[string]any)
		matcher, _ := group["matcher"].(string)
		if matcher != "" && matcher != "*" && !strings.Contains("|"+matcher+"|", "|Bash|") {
			continue
		}
		for _, cmd := range collectHookCommands(group["hooks"]) {
			if brand.IsManagedHookCommand(cmd, b) && strings.Contains(cmd, "--mode post-tool-use") {
				return true
			}
		}
	}
	return false
}

func collectHookCommands(v any) []string {
	var out []string
	switch x := v.(type) {
	case map[string]any:
		if cmd, ok := x["command"].(string); ok && strings.TrimSpace(cmd) != "" {
			out = append(out, cmd)
		}
		for _, val := range x {
			out = append(out, collectHookCommands(val)...)
		}
	case []any:
		for _, item := range x {
			out = append(out, collectHookCommands(item)...)
		}
	}
	return out
}
