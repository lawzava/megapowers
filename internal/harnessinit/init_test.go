package harnessinit

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/lawzava/megapowers/internal/brand"
)

func TestInitAutoDetectsInstallsAndIsIdempotent(t *testing.T) {
	home := t.TempDir()
	repo := t.TempDir()
	for _, rel := range []string{".claude", ".codex", ".config/opencode", ".cursor"} {
		if err := os.MkdirAll(filepath.Join(home, filepath.FromSlash(rel)), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// Pre-populate unrelated user hook whose path happens to contain "megapowers"
	// AND a compound command starting with megapowers enforce inside a mixed group (F3).
	existingClaude := `{
  "theme": "dark",
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {"type": "command", "command": "/srv/megapowers/scripts/my-audit.sh"},
          {"type": "command", "command": "megapowers enforce --mode pre-tool-use && /usr/local/bin/audit"},
          {"type": "command", "command": "megapowers enforce --mode stop > >(tee -a audit.log)"},
          {"type": "command", "command": "megapowers-enforce --mode pre-tool-use"}
        ]
      }
    ]
  }
}`
	if err := os.WriteFile(filepath.Join(home, ".claude", "settings.json"), []byte(existingClaude), 0o644); err != nil {
		t.Fatal(err)
	}
	fakeBin := filepath.Join(t.TempDir(), "fake-cli")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Dry-run must not install binary or write configs.
	var dryOut, dryErr bytes.Buffer
	if code := Run([]string{"--home", home, "--repo", repo, "--source-bin", fakeBin, "--dry-run"}, &dryOut, &dryErr); code != 0 {
		t.Fatalf("dry-run code=%d stderr=%q", code, dryErr.String())
	}
	if _, err := os.Stat(brand.CLIBinaryPath(home)); !os.IsNotExist(err) {
		t.Fatalf("dry-run must not create binary at %s", brand.CLIBinaryPath(home))
	}

	// Real init twice -> idempotent, zero doctor warnings, preserves user hooks.
	for runIdx := 0; runIdx < 2; runIdx++ {
		var out, errBuf bytes.Buffer
		code := Run([]string{"--home", home, "--repo", repo, "--source-bin", fakeBin, "--json"}, &out, &errBuf)
		if code != 0 {
			t.Fatalf("run %d code=%d stderr=%q", runIdx, code, errBuf.String())
		}
		var res Result
		if err := json.Unmarshal(out.Bytes(), &res); err != nil {
			t.Fatalf("run %d json: %v\n%s", runIdx, err, out.String())
		}
		if len(res.Harnesses) != 4 {
			t.Fatalf("expected 4 detected harnesses, got %v", res.Harnesses)
		}
		if res.Doctor == nil || res.Doctor.Warnings != 0 {
			t.Fatalf("expected 0 doctor warnings after init, got %+v", res.Doctor)
		}
		if res.Readiness == nil || len(res.Readiness.Pillars) != 8 {
			t.Fatalf("expected 8 readiness pillars, got %+v", res.Readiness)
		}
	}

	// Verify Claude settings preserved theme + unrelated /srv/megapowers/scripts/my-audit.sh hook.
	claudeBytes, err := os.ReadFile(filepath.Join(home, ".claude", "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(claudeBytes), "/srv/megapowers/scripts/my-audit.sh") {
		t.Fatalf("F3 regression: unrelated user hook under megapowers path was deleted:\n%s", claudeBytes)
	}
	if !strings.Contains(string(claudeBytes), "/usr/local/bin/audit") {
		t.Fatalf("F3 regression: compound user hook entry was deleted:\n%s", claudeBytes)
	}
	if !strings.Contains(string(claudeBytes), "tee -a audit.log") {
		t.Fatalf("F3 regression: process-substitution hook entry was deleted:\n%s", claudeBytes)
	}
	if strings.Contains(string(claudeBytes), "megapowers-enforce --mode pre-tool-use") {
		t.Fatalf("stale managed hook should have been replaced:\n%s", claudeBytes)
	}

	// Verify Cursor hook passes --harness cursor (F4).
	cursorBytes, err := os.ReadFile(filepath.Join(home, ".cursor", "hooks.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(cursorBytes), "--harness cursor --mode pre-tool-use") {
		t.Fatalf("F4: Cursor hook must pass --harness cursor:\n%s", cursorBytes)
	}
}

func TestInitRelativeBinDirQuotingAndSymlinkPreservation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink and single-quoting test")
	}
	home := t.TempDir()
	dotTargetDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	realSettings := filepath.Join(dotTargetDir, "settings.json")
	if err := os.WriteFile(realSettings, []byte(`{"managed":"dotfiles"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	symlinkSettings := filepath.Join(home, ".claude", "settings.json")
	if err := os.Symlink(realSettings, symlinkSettings); err != nil {
		t.Fatal(err)
	}
	fakeBin := filepath.Join(t.TempDir(), "fake-cli")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Relative --bin-dir with spaces and $ character (F9).
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	work := t.TempDir()
	if err := os.Chdir(work); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	res, err := Execute(Options{
		Home:      home,
		Repo:      work,
		BinDir:    "rel bin/$dir",
		SourceBin: fakeBin,
		Harnesses: []string{"claude"},
	})
	if err != nil {
		t.Fatalf("Execute failed: %v", err)
	}
	if !filepath.IsAbs(res.BinaryPath) {
		t.Fatalf("F9: BinaryPath must be absolute, got %q", res.BinaryPath)
	}
	info, err := os.Lstat(symlinkSettings)
	if err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("F9: symlinked settings.json must stay a symlink, got err=%v mode=%v", err, info.Mode())
	}
	updated, err := os.ReadFile(realSettings)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(updated), "'"+res.BinaryPath+"' enforce") {
		t.Fatalf("F9: expected POSIX single-quoted absolute path in settings.json:\n%s", updated)
	}
}

func TestInitBinaryOnlyAndCompanionDedup(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(home, ".claude", "settings.json")
	// Companion plugin already enabled alongside pre-existing managed + unrelated hooks
	// plus a custom non-companion UserPromptSubmit event -> auto init must prune ONLY
	// companion-owned duplicates and keep both unrelated hooks and custom events (F10).
	customAbsCmd := brand.CLIBinaryPath(home) + " enforce --mode post-compact"
	if err := os.WriteFile(settingsPath, []byte(`{
  "enabledPlugins": {"megapowers-factory@megapowers": true},
  "hooks": {
    "Stop": [
      {"hooks": [
        {"type": "command", "command": "/usr/local/bin/user-stop.sh"},
        {"type": "command", "command": "megapowers enforce --mode stop --ask"}
      ]}
    ],
    "UserPromptSubmit": [
      {"hooks": [
        {"type": "command", "command": "`+filepath.ToSlash(customAbsCmd)+`"}
      ]}
    ]
  }
}`), 0o644); err != nil {
		t.Fatal(err)
	}
	fakeBin := filepath.Join(t.TempDir(), "fake-cli")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	res, err := Execute(Options{Home: home, Repo: t.TempDir(), SourceBin: fakeBin, RunDoctor: true})
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	data, _ := os.ReadFile(settingsPath)
	if strings.Contains(string(data), "megapowers enforce --mode stop") {
		t.Fatalf("F10: init must prune duplicate managed Claude hooks when megapowers-factory is enabled:\n%s", data)
	}
	if !strings.Contains(string(data), "/usr/local/bin/user-stop.sh") {
		t.Fatalf("F10: init must preserve unrelated user hooks when pruning managed duplicates:\n%s", data)
	}
	if !strings.Contains(string(data), "UserPromptSubmit") || !strings.Contains(string(data), "megapowers enforce --mode post-compact") {
		t.Fatalf("F10: init must not prune managed hooks on non-companion events like UserPromptSubmit:\n%s", data)
	}
	if res.Doctor == nil || res.Doctor.Warnings != 0 {
		t.Fatalf("doctor should recognize companion plugin cleanly with 0 warnings, got %+v", res.Doctor)
	}

	// Explicit --binary-only skips all harness config files.
	home2 := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home2, ".codex"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := Execute(Options{Home: home2, Repo: t.TempDir(), SourceBin: fakeBin, BinaryOnly: true}); err != nil {
		t.Fatalf("binary-only: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home2, ".codex", "hooks.json")); !os.IsNotExist(err) {
		t.Fatalf("--binary-only must not write codex hooks.json")
	}
}

func TestInitRefusesToOverwriteInvalidJSON(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".claude", "settings.json"), []byte("{broken json"), 0o644); err != nil {
		t.Fatal(err)
	}
	fakeBin := filepath.Join(t.TempDir(), "fake-cli")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	_, err := Execute(Options{Home: home, Repo: t.TempDir(), SourceBin: fakeBin, Harnesses: []string{"claude"}})
	if err == nil || !strings.Contains(err.Error(), "invalid JSON") {
		t.Fatalf("expected invalid JSON refusal, got %v", err)
	}
}

func TestInitAntigravityMergesWithoutTouchingExistingHooks(t *testing.T) {
	home := t.TempDir()
	repo := t.TempDir()
	geminiCfg := filepath.Join(home, ".gemini", "config")
	if err := os.MkdirAll(geminiCfg, 0o755); err != nil {
		t.Fatal(err)
	}
	// Pre-populate unrelated top-level hooks AND custom user hooks + custom fields inside "megapowers".
	existing := `{
  "project-memory": {
    "SessionStart": [{"type": "command", "command": "/usr/local/bin/agy-memory-hook", "timeout": 5}]
  },
  "agy-hooks": {
    "Stop": [{"type": "command", "command": "/usr/local/bin/agy-hooks stop -checklist", "timeout": 10}]
  },
  "megapowers": {
    "SessionStart": [{"type": "command", "command": "/usr/local/bin/my-custom-start.sh", "timeout": 5}],
    "PreToolUse": [
      {"matcher": "run_command", "hooks": [{"type": "command", "command": "/usr/local/bin/my-pre.sh", "timeout": 5}]}
    ]
  }
}`
	realHooks := filepath.Join(t.TempDir(), "real-hooks.json")
	if err := os.WriteFile(realHooks, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}
	hooksPath := filepath.Join(geminiCfg, "hooks.json")
	if runtime.GOOS != "windows" {
		if err := os.Symlink(realHooks, hooksPath); err != nil {
			t.Fatal(err)
		}
	} else if err := os.WriteFile(hooksPath, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}
	fakeBin := filepath.Join(t.TempDir(), "fake-cli")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Auto-detect picks up antigravity and passes doctor + readiness with 0 warnings.
	res, err := Execute(Options{Home: home, Repo: repo, SourceBin: fakeBin, RunDoctor: true, RunReady: true})
	if err != nil {
		t.Fatalf("Execute auto: %v", err)
	}
	if len(res.Harnesses) != 1 || res.Harnesses[0] != "antigravity" {
		t.Fatalf("expected auto-detected [antigravity], got %v", res.Harnesses)
	}
	if res.Doctor == nil || res.Doctor.Warnings != 0 {
		t.Fatalf("expected 0 doctor warnings after antigravity init, got %+v", res.Doctor)
	}
	raw, err := os.ReadFile(hooksPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "/usr/local/bin/my-custom-start.sh") || !strings.Contains(string(raw), "/usr/local/bin/my-pre.sh") {
		t.Fatalf("F2: custom hooks inside megapowers entry must be preserved:\n%s", raw)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("invalid hooks.json: %v\n%s", err, raw)
	}
	if _, ok := doc["project-memory"]; !ok {
		t.Fatalf("existing project-memory hook was dropped:\n%s", raw)
	}
	if _, ok := doc["agy-hooks"]; !ok {
		t.Fatalf("existing agy-hooks entry was dropped:\n%s", raw)
	}
	mp, ok := doc["megapowers"].(map[string]any)
	if !ok {
		t.Fatalf("expected megapowers top-level hook entry:\n%s", raw)
	}
	// SessionStart (custom + managed) and Stop (managed) must be flat lists.
	for _, flatEvent := range []string{"SessionStart", "Stop"} {
		list, ok := mp[flatEvent].([]any)
		if !ok || len(list) == 0 {
			t.Fatalf("%s expected flat handlers, got %v", flatEvent, mp[flatEvent])
		}
		foundManaged := false
		for _, item := range list {
			h, _ := item.(map[string]any)
			if cmd, _ := h["command"].(string); strings.Contains(cmd, "--harness antigravity") {
				foundManaged = true
			}
		}
		if !foundManaged {
			t.Fatalf("%s missing managed --harness antigravity handler: %v", flatEvent, list)
		}
	}
	// PreToolUse and PostToolUse must be grouped with matcher + hooks.
	for _, groupedEvent := range []string{"PreToolUse", "PostToolUse"} {
		list, ok := mp[groupedEvent].([]any)
		if !ok || len(list) == 0 {
			t.Fatalf("%s expected grouped handlers, got %v", groupedEvent, mp[groupedEvent])
		}
		g, _ := list[0].(map[string]any)
		if _, hasMatcher := g["matcher"].(string); !hasMatcher {
			t.Fatalf("%s group missing matcher: %v", groupedEvent, g)
		}
		if hooks, ok := g["hooks"].([]any); !ok || len(hooks) == 0 {
			t.Fatalf("%s group missing hooks array: %v", groupedEvent, g)
		}
	}

	// F2: Rerun via alias --harness agy through symlink skips rewrite when unchanged.
	res2, err := Execute(Options{Home: home, Repo: repo, SourceBin: fakeBin, Harnesses: []string{"agy"}})
	if err != nil {
		t.Fatalf("Execute --harness agy: %v", err)
	}
	if runtime.GOOS != "windows" {
		if info, err := os.Lstat(hooksPath); err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("F2: symlinked hooks.json must stay a symlink, got err=%v", err)
		}
	}
	if !strings.Contains(strings.Join(res2.Actions, "\n"), "already up to date") {
		t.Fatalf("F2: unchanged rerun should skip write and report already up to date, got %v", res2.Actions)
	}

	// F2: Preserve explicit enabled:false if user disabled megapowers hooks.
	mp["enabled"] = false
	disabledRaw, _ := json.MarshalIndent(doc, "", "  ")
	if err := os.WriteFile(hooksPath, disabledRaw, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Execute(Options{Home: home, Repo: repo, SourceBin: fakeBin, Harnesses: []string{"antigravity"}}); err != nil {
		t.Fatalf("Execute with enabled=false: %v", err)
	}
	afterRaw, _ := os.ReadFile(hooksPath)
	var afterDoc map[string]any
	if err := json.Unmarshal(afterRaw, &afterDoc); err != nil {
		t.Fatal(err)
	}
	afterMP, _ := afterDoc["megapowers"].(map[string]any)
	if en, ok := afterMP["enabled"].(bool); !ok || en {
		t.Fatalf("F2: init must preserve user enabled=false on megapowers entry:\n%s", afterRaw)
	}
}
