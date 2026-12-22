package contracts

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/lawzava/megapowers/scripts/internal/maintain"
)

func TestEnforcementCompanionsStayOutsideShippedPlugin(t *testing.T) {
	root := repoRoot(t)
	for _, rel := range []string{
		"extras/enforcement/README.md",
		"extras/enforcement/cmd/megapowers-enforce/main.go",
		"extras/enforcement/claude/hooks.json",
		"extras/enforcement/codex/hooks.json",
		"extras/enforcement/opencode/megapowers-enforce.mjs",
		"extras/enforcement/opencode/v1.mjs",
		"extras/enforcement/opencode/package.json",
	} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); err != nil {
			t.Errorf("missing enforcement companion file %s: %v", rel, err)
		}
	}
	for _, rel := range []string{
		"extras/enforcement/claude/hooks.json",
		"extras/enforcement/codex/hooks.json",
	} {
		var doc struct {
			Hooks map[string][]any `json:"hooks"`
		}
		if err := json.Unmarshal([]byte(read(t, root, rel)), &doc); err != nil {
			t.Errorf("%s invalid JSON: %v", rel, err)
			continue
		}
		if len(doc.Hooks["PreToolUse"]) == 0 || len(doc.Hooks["Stop"]) == 0 {
			t.Errorf("%s must configure PreToolUse and Stop hooks", rel)
		}
	}
	var pkg struct {
		Type    string            `json:"type"`
		Exports map[string]string `json:"exports"`
	}
	if err := json.Unmarshal([]byte(read(t, root, "extras/enforcement/opencode/package.json")), &pkg); err != nil {
		t.Errorf("extras/enforcement/opencode/package.json invalid JSON: %v", err)
	} else if pkg.Type != "module" || pkg.Exports["./server"] != "./megapowers-enforce.mjs" || pkg.Exports["./v1"] != "./v1.mjs" {
		t.Errorf("extras/enforcement/opencode/package.json must export ./server and ./v1, got %+v", pkg)
	}
	if _, err := os.Stat(filepath.Join(root, "plugins/megapowers/enforcement")); !os.IsNotExist(err) {
		t.Error("enforcement companion must never live inside plugins/megapowers/")
	}
}

func TestEnforcementValidateRunsAllOpenCodeNodeSuites(t *testing.T) {
	root := repoRoot(t)
	src := read(t, root, "scripts/internal/maintain/validate.go")
	if strings.Contains(src, `"extras/enforcement/opencode/megapowers-enforce.test.mjs"`) {
		t.Error("validate.go must not hardcode only megapowers-enforce.test.mjs; it must discover all extras/enforcement/opencode/*.test.mjs suites")
	}
	if !strings.Contains(src, "OpenCodeTestFiles(") {
		t.Error("validate.go must use OpenCodeTestFiles to discover OpenCode Node test suites")
	}

	got, err := maintain.OpenCodeTestFiles(root)
	if err != nil {
		t.Fatalf("OpenCodeTestFiles(%q) failed: %v", root, err)
	}
	matches, err := filepath.Glob(filepath.Join(root, "extras", "enforcement", "opencode", "*.test.mjs"))
	if err != nil {
		t.Fatalf("glob OpenCode tests: %v", err)
	}
	var want []string
	for _, m := range matches {
		rel, err := filepath.Rel(root, m)
		if err != nil {
			t.Fatalf("rel %q: %v", m, err)
		}
		want = append(want, filepath.ToSlash(rel))
	}
	sort.Strings(want)
	if len(want) < 2 {
		t.Fatalf("expected multiple OpenCode test files, got %v", want)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("OpenCodeTestFiles(root) = %v, want %v", got, want)
	}

	if _, err := maintain.OpenCodeTestFiles(t.TempDir()); err == nil {
		t.Error("OpenCodeTestFiles on directory with no *.test.mjs must return an error")
	}
}

func TestFactoryCompanionPluginBoundaryAndGracefulHook(t *testing.T) {
	root := repoRoot(t)
	factoryRoot := filepath.Join(root, "plugins", "megapowers-factory")
	var wiring struct {
		Hooks map[string][]struct {
			Matcher string
			Hooks   []struct{ Command string }
		}
	}
	if err := json.Unmarshal([]byte(readFile(t, filepath.Join(factoryRoot, "hooks/hooks.json"))), &wiring); err != nil {
		t.Fatal(err)
	}
	failure := wiring.Hooks["PostToolUseFailure"]
	if len(failure) != 1 || failure[0].Matcher != "Bash" || len(failure[0].Hooks) != 1 || !strings.Contains(failure[0].Hooks[0].Command, "--mode post-tool-use") {
		t.Error("factory must report failed Bash calls to the session receipt")
	}
	for _, rel := range []string{
		".claude-plugin/plugin.json",
		"hooks/hooks.json",
		"bin/megapowers-hook.sh",
		"commands/ready.md",
		"commands/factory.md",
		"commands/verify.md",
		"commands/sync.md",
		"commands/review.md",
		"agents/verifier.md",
		"README.md",
	} {
		if _, err := os.Stat(filepath.Join(factoryRoot, filepath.FromSlash(rel))); err != nil {
			t.Errorf("missing factory companion file %s: %v", rel, err)
		}
	}
	if _, err := os.Stat(filepath.Join(factoryRoot, "skills")); !os.IsNotExist(err) {
		t.Error("plugins/megapowers-factory must not ship a skills/ directory")
	}

	// Hook wrapper must never brick when binary is absent (exit 0, SessionStart emits hint).
	hookScript := filepath.Join(factoryRoot, "bin", "megapowers-hook.sh")
	emptyHome := t.TempDir()
	env := []string{"HOME=" + emptyHome, "PATH=/usr/bin:/bin", "MEGAPOWERS_BIN="}
	out, code := run(t, root, env, hookScript, "--mode", "session-start")
	if code != 0 || !strings.Contains(out, "megapowers init --binary-only") {
		t.Fatalf("missing-binary session-start must exit 0 with setup hint, got code=%d out=%q", code, out)
	}
	out, code = run(t, root, env, hookScript, "--mode", "pre-tool-use", "--ask")
	if code != 0 || strings.TrimSpace(out) != "" {
		t.Fatalf("missing-binary pre-tool-use must exit 0 cleanly, got code=%d out=%q", code, out)
	}

	// F13: Installed-binary branch at the default ~/.config/megapowers/bin/megapowers
	// path (without MEGAPOWERS_BIN) delegates cleanly to `megapowers enforce`.
	installedHome := t.TempDir()
	defaultBin := filepath.Join(installedHome, ".config", "megapowers", "bin", "megapowers")
	if err := os.MkdirAll(filepath.Dir(defaultBin), 0o755); err != nil {
		t.Fatal(err)
	}
	if buildOut, buildCode := run(t, root, nil, "go", "build", "-o", defaultBin, "./cmd/megapowers"); buildCode != 0 {
		t.Fatalf("build cmd/megapowers failed (exit %d):\n%s", buildCode, buildOut)
	}
	liveEnv := []string{"HOME=" + installedHome, "PATH=/usr/bin:/bin", "MEGAPOWERS_BIN="}
	liveOut, liveCode := run(t, root, liveEnv, hookScript, "--mode", "session-start")
	if liveCode != 0 || !strings.Contains(liveOut, "factual anchor") {
		t.Fatalf("installed-binary session-start must emit factual anchor, got code=%d out=%q", liveCode, liveOut)
	}
	// Verify PreToolUse delegates stdin payload and escalates destructive command.
	cmd := exec.Command(hookScript, "--mode", "pre-tool-use", "--ask")
	cmd.Dir = root
	cmd.Env = append(os.Environ(), liveEnv...)
	cmd.Stdin = strings.NewReader(`{"tool_name":"Bash","tool_input":{"command":"git push --force origin main"}}`)
	rawResp, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(rawResp), `"permissionDecision":"ask"`) {
		t.Fatalf("installed-binary pre-tool-use must escalate destructive push to ask, got err=%v out=%q", err, string(rawResp))
	}
}
