package readiness

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lawzava/megapowers/internal/brand"
)

func TestAuditEmptyVsReadyRepo(t *testing.T) {
	emptyRepo := t.TempDir()
	emptyHome := t.TempDir()
	rep, err := Audit(emptyRepo, emptyHome)
	if err != nil {
		t.Fatalf("Audit empty: %v", err)
	}
	if len(rep.Pillars) != 8 {
		t.Fatalf("expected 8 pillars, got %d", len(rep.Pillars))
	}
	if rep.Grade != "F" || rep.Score != 0 {
		t.Fatalf("expected F (0/100) for empty repo, got %s (%d)", rep.Grade, rep.Score)
	}

	// Build a fully ready repo + wired home.
	repo := t.TempDir()
	home := t.TempDir()
	write := func(base, rel, body string) {
		t.Helper()
		p := filepath.Join(base, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(repo, "AGENTS.md", "# Repo\nRun go test ./...\n")
	write(repo, "blueprint.json", `{"repo":"example/app","merge_policy":"never-auto-merge","gates":{"test":["go","test","./..."]},"risk_tiers":{"tier0_mechanical_globs":["docs/**"],"tier0_max_changed_lines":100,"tier2_deny_zone_globs":["AGENTS.md","blueprint.json",".archlint.json",".github/workflows/**"]}}`)
	write(repo, ".archlint.json", `{"no_cycles":true}`)
	write(repo, "go.mod", "module example.com/app\ngo 1.25\n")
	write(repo, ".gitignore", "bin/\n")
	write(repo, ".github/workflows/ci.yml", "name: ci\n")
	write(repo, "app_test.go", "package app\n")

	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	git("init", "-q", "-b", "main")
	git("config", "user.email", "test@example.com")
	git("config", "user.name", "Test")
	git("add", ".")
	git("commit", "-q", "-m", "init")

	binPath := brand.CLIBinaryPath(home)
	if err := os.MkdirAll(filepath.Dir(binPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(binPath, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	write(home, ".claude/settings.json", `{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"`+filepath.ToSlash(binPath)+` enforce --mode stop"}]}]}}`)

	var out, errBuf bytes.Buffer
	code := Run([]string{"--repo", repo, "--home", home, "--json"}, &out, &errBuf)
	if code != 0 {
		t.Fatalf("Run failed: code=%d stderr=%q", code, errBuf.String())
	}
	var full Report
	if err := json.Unmarshal(out.Bytes(), &full); err != nil {
		t.Fatalf("unmarshal json: %v\n%s", err, out.String())
	}
	if full.Grade != "A" || full.Score != 100 {
		t.Fatalf("expected Grade A (100/100), got %s (%d): %+v", full.Grade, full.Score, full.Pillars)
	}

	var textOut bytes.Buffer
	FormatText(&textOut, full)
	if !strings.Contains(textOut.String(), "Grade A (100/100)") {
		t.Fatalf("unexpected text output:\n%s", textOut.String())
	}
	bpData, err := os.ReadFile(filepath.Join(repo, "blueprint.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(repo, "blueprint.json")); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if code := Run([]string{"--repo", repo, "--home", emptyHome, "--strict"}, &out, &errBuf); code != 0 {
		t.Errorf("optional blueprint and integration must not block strict project checks: %d %s", code, errBuf.String())
	}
	write(repo, "blueprint.json", "{broken")
	if code := Run([]string{"--repo", repo, "--home", emptyHome, "--strict"}, &out, &errBuf); code != 1 {
		t.Errorf("invalid project policy must fail strict: %d", code)
	}
	write(repo, "blueprint.json", string(bpData))

	// F12: unrelated JSON string containing "megapowers" must NOT earn full Enforcement Guardrails credit.
	fakeHome := t.TempDir()
	fakeBin := brand.CLIBinaryPath(fakeHome)
	if err := os.MkdirAll(filepath.Dir(fakeBin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	// F12: command outside "hooks" (e.g. statusLine) must NOT earn Enforcement Guardrails credit.
	write(fakeHome, ".claude/settings.json", `{"statusLine":{"command":"`+filepath.ToSlash(fakeBin)+` enforce --mode stop"},"hooks":{}}`)
	repFake, err := Audit(repo, fakeHome)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range repFake.Pillars {
		if p.ID == "harness_guardrails" && p.Status == "pass" {
			t.Fatalf("F12: unrelated string containing megapowers must not pass harness_guardrails: %+v", p)
		}
	}
}

func TestStructuralOnlyAndStrict(t *testing.T) {
	repo, home := t.TempDir(), t.TempDir()
	for file, data := range map[string]string{"package.json": `{"scripts":{"test":"exit 1"}}`, "empty.test.js": ""} {
		if err := os.WriteFile(filepath.Join(repo, file), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	args := []string{"--repo", repo, "--home", home}
	var out, stderr bytes.Buffer
	if code := Run(args, &out, &stderr); code != 0 {
		t.Fatal(code)
	}
	for _, want := range []string{"Project signals", "Local integration", "not run", "optional", "25/100"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("missing %q in %s", want, out.String())
			break
		}
	}
	out.Reset()
	if code := Run(append(args, "--strict", "--json"), &out, &stderr); code != 1 || !json.Valid(out.Bytes()) || !strings.Contains(out.String(), `"checks_run": false`) {
		t.Errorf("strict must still emit a structural report: %d %s %s", code, out.String(), stderr.String())
	}
}

func TestAlternativeSignals(t *testing.T) {
	repo := t.TempDir()
	for _, name := range []string{"pom.xml", "Jenkinsfile", ".gitignore", "src/WidgetTest.java"} {
		file := filepath.Join(repo, name)
		if err := os.MkdirAll(filepath.Dir(file), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("placeholder"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, p := range []Pillar{checkQualityGates(repo), checkCISecurity(repo), checkTestSuite(repo)} {
		if p.Status != "pass" {
			t.Errorf("missing structural signal %s", p.ID)
		}
	}
}

func TestAuditMonorepoArchLintAndLocalOpenCodePlugin(t *testing.T) {
	write := func(base, rel, body string) {
		t.Helper()
		p := filepath.Join(base, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Cache, node_modules, and dangling linter symlinks must not pass arch_lint.
	noiseRepo := t.TempDir()
	write(noiseRepo, ".cache/golangci-lint/.golangci.yml", "run: {}\n")
	write(noiseRepo, "node_modules/pkg/eslint.config.js", "export default [];\n")
	if err := os.Symlink(filepath.Join(noiseRepo, "missing.yml"), filepath.Join(noiseRepo, ".golangci.yml")); err != nil {
		t.Fatal(err)
	}
	repNoise, err := Audit(noiseRepo, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range repNoise.Pillars {
		if p.ID == "arch_lint" && p.Status == "pass" {
			t.Fatalf("cache/node_modules/dangling-symlink linter files must not pass arch_lint: %+v", p)
		}
	}

	// Nested-only monorepo (no root linter config) must pass arch_lint, including via symlinked repo root.
	nestedRepo := t.TempDir()
	write(nestedRepo, "apps/api/.golangci.yml", "version: \"2\"\n")
	write(nestedRepo, "frontend/ui/.eslintrc.cjs", "module.exports = {};\n")
	linkParent := t.TempDir()
	repoLink := filepath.Join(linkParent, "mono-link")
	if err := os.Symlink(nestedRepo, repoLink); err != nil {
		t.Fatal(err)
	}

	home := t.TempDir()
	binPath := brand.CLIBinaryPath(home)
	write(home, ".config/megapowers/bin/"+filepath.Base(binPath), "#!/bin/sh\n")
	if err := os.Chmod(binPath, 0o755); err != nil {
		t.Fatal(err)
	}
	write(home, ".config/opencode/opencode.json", `{"plugins":[]}`)
	write(home, ".config/opencode/plugins/opencode-megapowers-enforce/package.json", `{"name":"opencode-megapowers-enforce","type":"module","exports":{"./server":"./server.js"}}`)
	write(home, ".config/opencode/plugins/opencode-megapowers-enforce/megapowers-enforce.mjs", "export function createMegapowersEnforceV2Plugin() { return {}; }\n")
	write(home, ".config/opencode/plugins/opencode-megapowers-enforce/server.js", "import { createMegapowersEnforceV2Plugin } from \"./megapowers-enforce.mjs\";\nexport default createMegapowersEnforceV2Plugin({ mode: \"ask\" });\n")

	rep, err := Audit(repoLink, home)
	if err != nil {
		t.Fatal(err)
	}
	var archOK, guardOK bool
	for _, p := range rep.Pillars {
		if p.ID == "arch_lint" {
			if p.Status != "pass" || !strings.Contains(p.Detail, "apps/api/.golangci.yml") {
				t.Fatalf("expected nested-only monorepo arch_lint pass, got %+v", p)
			}
			archOK = true
		}
		if p.ID == "harness_guardrails" {
			if p.Status != "pass" || !strings.Contains(p.Detail, "opencode") {
				t.Fatalf("expected local OpenCode plugin to pass harness_guardrails, got %+v", p)
			}
			guardOK = true
		}
	}
	if !archOK || !guardOK {
		t.Fatalf("missing expected pillars: archOK=%v guardOK=%v", archOK, guardOK)
	}

	// Root eslint.config.base.mjs passes even without nested configs.
	baseRootRepo := t.TempDir()
	write(baseRootRepo, "eslint.config.base.mjs", "export default [];\n")
	repBase, err := Audit(baseRootRepo, home)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range repBase.Pillars {
		if p.ID == "arch_lint" && p.Status != "pass" {
			t.Fatalf("expected eslint.config.base.mjs to pass arch_lint, got %+v", p)
		}
	}

	// Malformed opencode.json must not credit opencode even when local plugin exists.
	write(home, ".config/opencode/opencode.json", `{invalid`)
	repBadOC, err := Audit(nestedRepo, home)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range repBadOC.Pillars {
		if p.ID == "harness_guardrails" && p.Status == "pass" {
			t.Fatalf("malformed opencode.json must not pass harness_guardrails: %+v", p)
		}
	}

	// Complete enabled Antigravity hooks pass harness_guardrails; disabled, partial, or malformed do not (F5).
	agyHome := t.TempDir()
	agyBin := brand.CLIBinaryPath(agyHome)
	write(agyHome, ".config/megapowers/bin/"+filepath.Base(agyBin), "#!/bin/sh\n")
	if err := os.Chmod(agyBin, 0o755); err != nil {
		t.Fatal(err)
	}
	bSlash := filepath.ToSlash(agyBin)
	for name, body := range map[string]string{
		"disabled":       `{"megapowers":{"enabled":false,"SessionStart":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode session-start"}],"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use"}]}],"PostToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use"}]}],"Stop":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop"}]}}`,
		"partial":        `{"megapowers":{"PreToolUse":[{"matcher":"run_command","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use"}]}],"PostToolUse":[{"matcher":"run_command","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use"}]}],"Stop":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop"}]}}`,
		"missingMatcher": `{"megapowers":{"SessionStart":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode session-start"}],"PreToolUse":[{"hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use"}]}],"PostToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use"}]}],"Stop":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop"}]}}`,
		"malformedStop":  `{"megapowers":{"SessionStart":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode session-start"}],"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use"}]}],"PostToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use"}]}],"Stop":[{"matcher":"*","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop"}]}]}}`,
	} {
		write(agyHome, ".gemini/config/hooks.json", body)
		repBad, err := Audit(nestedRepo, agyHome)
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range repBad.Pillars {
			if p.ID == "harness_guardrails" && p.Status == "pass" {
				t.Fatalf("F5 %s antigravity hooks must not pass harness_guardrails: %+v", name, p)
			}
		}
	}
	completeAgy := `{"megapowers":{"SessionStart":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode session-start"}],"PreToolUse":[{"matcher":"run_command","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use --ask"}]},{"matcher":"edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode bar-guard --ask"}]}],"PostToolUse":[{"matcher":"run_command|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use --ask"}]}],"Stop":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop --ask"}]}}`
	write(agyHome, ".gemini/config/hooks.json", completeAgy)
	repAgyOn, err := Audit(nestedRepo, agyHome)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range repAgyOn.Pillars {
		if p.ID == "harness_guardrails" && (p.Status != "pass" || !strings.Contains(p.Detail, "antigravity")) {
			t.Fatalf("complete enabled antigravity hooks must pass harness_guardrails: %+v", p)
		}
	}
}
