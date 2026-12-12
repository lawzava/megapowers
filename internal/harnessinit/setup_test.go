package harnessinit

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

func setupCLI(t *testing.T) (string, string, func(int, ...string) string) {
	t.Helper()
	home, repo := t.TempDir(), t.TempDir()
	src := filepath.Join(repo, "cli")
	if err := os.WriteFile(src, []byte("original"), 0755); err != nil {
		t.Fatal(err)
	}
	return home, filepath.Join(home, ".config", "opencode", "opencode.json"), func(want int, args ...string) string {
		t.Helper()
		var out, stderr bytes.Buffer
		code := Run(append([]string{"--home", home, "--repo", repo, "--source-bin", src}, args...), &out, &stderr)
		if code != want {
			t.Fatalf("%v: got %d want %d: %s %s", args, code, want, out.String(), stderr.String())
		}
		return out.String()
	}
}

func fixture(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
}

func contents(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestExistingOpenCodeUnchanged(t *testing.T) {
	pkg, err := filepath.Abs("../../packages/opencode-megapowers")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range []string{
		`{"plugins":[{"package":"` + pkg + `","options":{"mode":"advisory","runawayGuard":false}}]}`,
		`{"plugins":[{"package":"` + pkg + `","options":{"enabled":false}}]}`,
		`{"plugins":[{"package":"` + pkg + `","options":{"mode":"ask"}}]}`,
		`{"plugins":[{"package":"` + pkg + `","enabled":false}]}`,
		`{"plugin":["opencode-megapowers"]}`,
		`{"plugin":["opencode-megapowers@1.2.3"]}`,
		`{"plugin":[["opencode-megapowers",{"enabled":false}]]}`,
	} {
		_, path, run := setupCLI(t)
		fixture(t, path, entry)
		out := run(0, "--harness", "opencode", "--opencode-package", pkg)
		if got := contents(t, path); got != entry {
			t.Errorf("changed registration: %s", got)
		}
		if strings.Contains(entry, `"enabled":false`) && (!strings.Contains(out, "disabled") || strings.Contains(out, "[OK  ] opencode-plugin")) {
			t.Errorf("disabled reported active: %s", out)
		}
		if strings.Contains(entry, "advisory") && !strings.Contains(out, "advisory") {
			t.Errorf("lost existing mode: %s", out)
		}
		if strings.Contains(entry, "@1.2.3") && !strings.Contains(out, "registered") {
			t.Errorf("lost npm registration: %s", out)
		}
		run(0, "--undo", "--harness", "opencode")
		if got := contents(t, path); got != entry {
			t.Errorf("removed user registration: %s", got)
		}
	}
}

func TestUnverifiedNPM(t *testing.T) {
	for _, spec := range []string{`"opencode-megapowers"`, `"opencode-megapowers@1.2.3"`, `["opencode-megapowers",{"enabled":false}]`, `"opencode-megapowers@latest"`} {
		_, path, run := setupCLI(t)
		original := `{"plugin":["other",` + spec + `]}`
		fixture(t, path, original)
		if strings.Contains(spec, "@latest") {
			fixture(t, filepath.Join(filepath.Dir(path), "plugins", "opencode-megapowers.js"), `export const OpenCodeMegapowers = {}`)
		}
		var res Result
		if err := json.Unmarshal([]byte(run(0, "--harness", "opencode", "--json")), &res); err != nil {
			t.Fatal(err)
		}
		guidance := func(s string) bool {
			return strings.Contains(s, "manually remove") && strings.Contains(s, "init --") && strings.Contains(s, "--opencode-package")
		}
		want := "unknown"
		if strings.Contains(spec, "false") {
			want = "disabled"
		}
		if contents(t, path) != original || !guidance(strings.Join(res.Actions, " ")) || res.EffectiveModes["opencode"] != want {
			t.Errorf("setup: %v %v", res.Actions, res.EffectiveModes)
		}
		found := false
		for _, c := range res.Doctor.Checks {
			if c.Name == "opencode-plugin" {
				found = c.Status != "ok" && guidance(c.Detail)
			}
		}
		if !found {
			t.Errorf("doctor lacks npm recovery: %s", spec)
		}
		for _, p := range res.Readiness.Pillars {
			if p.ID == "harness_guardrails" && (p.Status == "pass" || strings.Contains(p.Detail, "(opencode)")) {
				t.Errorf("credited unresolved registration: %+v", p)
			}
		}
	}
}

func TestRegistrationWriteFailureRetry(t *testing.T) {
	home, path, run := setupCLI(t)
	pkg, err := filepath.Abs("../../packages/opencode-megapowers")
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(home, "missing settings")
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
	var res Result
	if err := json.Unmarshal([]byte(run(1, "--opencode-package", pkg, "--mode", "block", "--json")), &res); err != nil {
		t.Fatal(err)
	}
	receipt := filepath.Join(brand.ConfigDir(home), "init-opencode.json")
	before := contents(t, receipt)
	for _, want := range []string{receipt, "init --harness opencode", "--opencode-package " + quoteCommandPath(pkg), "--mode block", "--home " + quoteCommandPath(home)} {
		if !strings.Contains(res.Error, want) {
			t.Errorf("missing retry %q: %s", want, res.Error)
		}
	}
	fixture(t, target, `{}`)
	run(0, "--opencode-package", pkg, "--mode", "block")
	if contents(t, receipt) != before || strings.Count(contents(t, path), pkg) != 1 {
		t.Fatal("retry failed to reuse receipt")
	}
}

func TestOrphanReceiptRecovery(t *testing.T) {
	home, path, run := setupCLI(t)
	pkg, err := filepath.Abs("../../packages/opencode-megapowers")
	if err != nil {
		t.Fatal(err)
	}
	run(0, "--opencode-package", pkg)
	receipt := filepath.Join(brand.ConfigDir(home), "init-opencode.json")
	before := contents(t, receipt)
	fixture(t, path, `{"plugins":["other"]}`)
	for _, out := range []string{
		run(0, "--harness", "opencode", "--dry-run"),
		run(1, "--opencode-package", pkg, "--mode", "block", "--json"),
		run(0, "--undo", "--harness", "opencode", "--dry-run"),
		run(0, "--undo", "--harness", "opencode"),
	} {
		if !strings.Contains(out, receipt) || !strings.Contains(out, path) || !strings.Contains(out, "move") || !strings.Contains(out, "retry") {
			t.Errorf("missing orphan recovery: %.400s", out)
		}
	}
	if contents(t, receipt) != before || contents(t, path) != `{"plugins":["other"]}` {
		t.Fatal("orphan recovery overwrote user files")
	}
	run(0, "--opencode-package", pkg)
	if strings.Count(contents(t, path), pkg) != 1 {
		t.Fatal("exact retry failed")
	}
}

func TestOtherAntigravityGroupConflict(t *testing.T) {
	home, _, run := setupCLI(t)
	path := filepath.Join(home, ".gemini", "config", "hooks.json")
	before := `{"custom":{"Stop":[{"command":"/old/megapowers enforce --harness antigravity --mode stop"}]}}`
	fixture(t, path, before)
	out := run(0, "--harness", "antigravity", "--no-doctor", "--no-ready")
	if !strings.Contains(out, "antigravity: conflict") || contents(t, path) != before {
		t.Fatal(out)
	}
}

func TestHookSetupConflict(t *testing.T) {
	for _, host := range []string{"claude", "codex", "cursor", "antigravity"} {
		t.Run(host, func(t *testing.T) {
			home, _, run := setupCLI(t)
			rel, _, _ := hookPlan(host)
			path := filepath.Join(home, rel)
			run(0, "--harness", host)
			before := contents(t, path)
			check := func(args ...string) {
				t.Helper()
				out := run(0, append([]string{"--harness", host, "--no-doctor", "--no-ready"}, args...)...)
				if contents(t, path) != before || !strings.Contains(out, host+": conflict") || !strings.Contains(out, "review") || !strings.Contains(out, path) || !strings.Contains(out, "warning:") {
					t.Errorf("conflicting setup: %s", out)
				}
			}
			newBin := filepath.Join(home, "new bin")
			check("--dry-run", "--bin-dir", newBin)
			check("--bin-dir", newBin)
			for _, dry := range []string{"--dry-run", "--dry-run=false"} {
				out := run(0, "--undo", "--harness", host, "--bin-dir", newBin, dry, "--no-doctor", "--no-ready")
				if !strings.Contains(out, "megapowers handlers remain") || !strings.Contains(out, "--bin-dir") {
					t.Errorf("missing retained handler notice: %s", out)
				}
			}
			if contents(t, path) != before {
				t.Error("undo removed a different installation")
			}
			if host != "cursor" {
				before = strings.Replace(before, `"timeout": 5`, `"timeout": 15`, 1)
				fixture(t, path, before)
				check("--mode", "block")
			}
		})
	}
}

func TestCompanionPruneConflict(t *testing.T) {
	home, _, run := setupCLI(t)
	path := filepath.Join(home, ".claude", "settings.json")
	fixture(t, path, `{"enabledPlugins":{"megapowers-factory":true},"hooks":{"Stop":[{"hooks":[
		{"type":"command","command":"megapowers enforce --mode stop --ask"},
		{"type":"command","command":"/other/megapowers enforce --mode stop","timeout":8}
	]}]}}`)
	out := run(0, "--no-doctor", "--no-ready")
	got := contents(t, path)
	if !strings.Contains(out, "claude: conflict") || !strings.Contains(out, "review") || strings.Count(got, " enforce ") != 1 || !strings.Contains(got, "/other/") {
		t.Fatal(out, got)
	}
}

func TestExactBareHookUpgradeAndDoctorAgreement(t *testing.T) {
	home, _, run := setupCLI(t)
	path := filepath.Join(home, ".claude", "settings.json")
	fixture(t, path, `{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"megapowers enforce --mode stop --ask"}]}]}}`)
	out := run(0, "--harness", "claude", "--mode", "block")
	got := contents(t, path)
	if strings.Count(got, " enforce --mode stop") != 1 || !strings.Contains(got, filepath.Join(home, ".config/megapowers/bin/megapowers")+" enforce --mode stop") {
		t.Fatal(got)
	}
	modes := "bar-guard=block, pre-tool-use=block, stop=block"
	if !strings.Contains(out, "claude: "+modes) || !strings.Contains(out, "configured flags: "+modes) {
		t.Fatal(out)
	}
}

func TestDisabledClaudeAndCompanionModes(t *testing.T) {
	home, _, run := setupCLI(t)
	path := filepath.Join(home, ".claude", "settings.json")
	fixture(t, path, `{"enabledPlugins":{"megapowers-factory":true}}`)
	if out := run(0, "--mode", "block", "--no-doctor", "--no-ready"); !strings.Contains(out, "stop=ask (advisory)") || !strings.Contains(out, "pre-tool-use=ask") {
		t.Error(out)
	}
	fixture(t, path, `{"disableAllHooks":true,"enabledPlugins":{"megapowers-factory":true}}`)
	for _, args := range [][]string{nil, {"--harness", "claude"}} {
		out := run(0, args...)
		if !strings.Contains(out, "claude: disabled") || strings.Contains(out, "[OK  ] claude-hooks") || strings.Contains(out, "configuration found (claude)") || strings.Contains(out, "stop=ask") {
			t.Errorf("disabled hooks credited: %.550s", out)
		}
	}
}

func TestRejectPositionalBeforeUndoFlags(t *testing.T) {
	home, _, run := setupCLI(t)
	run(0, "--harness", "claude")
	path := filepath.Join(home, ".claude", "settings.json")
	before := contents(t, path)
	run(2, "--undo", "--harness", "claude", "codex", "--dry-run")
	if contents(t, path) != before {
		t.Fatal("ignored trailing preview flag and removed hooks")
	}
}

func TestOpenCodeNoImplicitInstall(t *testing.T) {
	_, path, run := setupCLI(t)
	if out := run(0, "--harness", "opencode"); !strings.Contains(out, "--opencode-package") {
		t.Errorf("missing guidance: %s", out)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("wrote unresolvable registration")
	}
	run(1, "--harness", "opencode", "--opencode-package", t.TempDir())
	pkg, err := filepath.Abs("../../packages/opencode-megapowers")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(filepath.Dir(path), "plugins"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(pkg, filepath.Join(filepath.Dir(path), "plugins", "opencode-megapowers")); err != nil {
		t.Fatal(err)
	}
	out := run(0, "--harness", "opencode", "--opencode-package", pkg)
	if _, err := os.Stat(path); !os.IsNotExist(err) || !strings.Contains(out, "autoload") {
		t.Errorf("duplicate autoload: %s", out)
	}
}

func TestRefuseToOverwriteOtherReceipt(t *testing.T) {
	home, path, run := setupCLI(t)
	pkg, err := filepath.Abs("../../packages/opencode-megapowers")
	if err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(home, "other")
	fixture(t, other, "keep me")
	receipt := filepath.Join(brand.ConfigDir(home), "init-opencode.json")
	if err := os.MkdirAll(filepath.Dir(receipt), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, receipt); err != nil {
		t.Fatal(err)
	}
	run(1, "--harness", "opencode", "--opencode-package", pkg)
	if _, err := os.Stat(path); !os.IsNotExist(err) || contents(t, other) != "keep me" {
		t.Fatal("overwrote unrelated receipt")
	}
}

func TestPackagePathAloneTargetsOnlyOpenCode(t *testing.T) {
	home, path, run := setupCLI(t)
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0755); err != nil {
		t.Fatal(err)
	}
	pkg, err := filepath.Abs("../../packages/opencode-megapowers")
	if err != nil {
		t.Fatal(err)
	}
	run(0, "--opencode-package", pkg, "--mode", "advisory")
	if !strings.Contains(contents(t, path), `"mode": "advisory"`) {
		t.Fatal("missing explicit local registration")
	}
	if _, err := os.Stat(filepath.Join(home, ".claude", "settings.json")); !os.IsNotExist(err) {
		t.Fatal("configured unrelated host")
	}
	run(1, "--harness", "claude", "--opencode-package", pkg)
}

func TestRefuseAmbiguousSettings(t *testing.T) {
	home, _, run := setupCLI(t)
	path := filepath.Join(home, ".claude", "settings.json")
	for _, text := range []string{`{"hooks":{},"hooks":{"Stop":[]}}`, `{"nested":[{"id":1,"id":2}]}`, `null`} {
		fixture(t, path, text)
		run(1, "--harness", "claude")
		if got := contents(t, path); got != text {
			t.Fatal(got)
		}
	}
}

func TestUndoPreservesEnabledFlagsAndCustomHandlers(t *testing.T) {
	home, _, run := setupCLI(t)
	path := filepath.Join(home, ".gemini", "config", "hooks.json")
	fixture(t, path, `{"megapowers":{"enabled":false},"another":{"enabled":true}}`)
	out := run(0, "--harness", "antigravity")
	if !strings.Contains(out, "antigravity: disabled") || strings.Contains(out, "[OK  ] antigravity-hooks") || strings.Contains(out, "configuration found (antigravity)") {
		t.Errorf("disabled host counted: %s", out)
	}
	user := strings.Replace(contents(t, path), `"timeout": 5`, `"timeout": 55`, 1)
	fixture(t, path, user)
	if out := run(0, "--harness", "antigravity", "--undo", "--dry-run"); !strings.Contains(out, "megapowers handlers remain") || contents(t, path) != user {
		t.Error(out)
	}
	if out := run(0, "--harness", "antigravity", "--undo"); !strings.Contains(out, "megapowers handlers remain") || !strings.Contains(out, "removed managed") {
		t.Error(out)
	}
	got := contents(t, path)
	if !strings.Contains(got, `"timeout": 55`) || !strings.Contains(got, `"enabled": false`) || !strings.Contains(got, "another") || strings.Count(got, " enforce ") != 1 {
		t.Fatal(got)
	}
}

func TestPartialRetryAndModes(t *testing.T) {
	home, _, run := setupCLI(t)
	claude := filepath.Join(home, ".claude", "settings.json")
	codex := filepath.Join(home, ".codex", "hooks.json")
	fixture(t, codex, "invalid")
	if out := run(1, "--harness", "claude,codex"); !strings.Contains(out, "Partial progress") || !strings.Contains(out, claude) {
		t.Fatal(out)
	}
	fixture(t, codex, `{"settings":{"keep":true}}`)
	for _, mode := range []string{"advisory", "block", "ask"} {
		run(0, "--harness", "claude,codex", "--mode", mode)
		got := contents(t, codex)
		if strings.Count(got, " enforce ") != 3 || strings.Count(contents(t, claude), " enforce ") != 6 || strings.Contains(got, "--ask") || strings.Contains(got, "--block") {
			t.Fatal(got)
		}
		if strings.Count(got, "--advisory") != map[string]int{"advisory": 2, "block": 0, "ask": 1}[mode] {
			t.Fatal(got)
		}
	}
	run(0, "--harness", "codex", "--undo")
	if !strings.Contains(contents(t, codex), "keep") || !strings.Contains(contents(t, claude), " enforce ") {
		t.Fatal("scoped undo modified other host or settings")
	}
}

func TestSetupUndoMultipleHosts(t *testing.T) {
	home, path, run := setupCLI(t)
	pkg, err := filepath.Abs("../../packages/opencode-megapowers")
	if err != nil {
		t.Fatal(err)
	}
	fixture(t, path, `{"plugins":[{"package":"other"}],"id":9007199254740993}`)
	hosts := "claude,codex,cursor,agy,opencode"
	for range 2 {
		out := run(0, "--harness", hosts, "--opencode-package", pkg, "--json")
		for _, want := range []string{`"effective_modes"`, `"codex": "pre-tool-use=block, stop=advisory"`, `"opencode": "ask"`, `"cursor": "pre-tool-use=ask, stop=ask (advisory)"`, `"antigravity": "bar-guard=ask, pre-tool-use=ask, stop=ask (advisory)"`, `"claude": "bar-guard=ask, pre-tool-use=ask, stop=ask (advisory)"`, `"live_verified": false`} {
			if !strings.Contains(out, want) {
				t.Errorf("missing %s: %s", want, out)
				break
			}
		}
	}
	if data := contents(t, path); strings.Count(data, pkg) != 1 || !strings.Contains(data, "9007199254740993") || strings.Contains(data, `"plugin":`) {
		t.Fatal(data)
	}
	// Load the generated local package from a clean home, not a host session.
	if node, err := exec.LookPath("node"); err == nil {
		cmd := exec.Command(node, "--input-type=module", "-e", `
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const entry = json(process.argv[1]).plugins[1];
const server = json(entry.package+'/package.json').exports['./server'];
const plugin = await import(pathToFileURL(entry.package+'/'+server));
if (typeof plugin.createOpenCodeMegapowersPlugin(entry.options).setup !== 'function') process.exit(1);
`, path)
		cmd.Dir, cmd.Env = home, []string{"HOME=" + home, "PATH=/nonexistent"}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("load local package: %s: %s", err, out)
		}
	}
	bin := brand.CLIBinaryPath(home)
	fixture(t, bin, "keep me")
	claude := filepath.Join(home, ".claude", "settings.json")
	doc, err := readJSONMap(claude)
	if err != nil {
		t.Fatal(err)
	}
	group := doc["hooks"].(map[string]any)["Stop"].([]any)[0].(map[string]any)
	list := group["hooks"].([]any)
	for _, cmd := range []string{"audit", "/custom/megapowers enforce --mode stop --ask", bin + " enforce --mode stop --ask && audit", bin + " enforce --mode stop --ask --custom"} {
		list = append(list, map[string]any{"command": cmd, "type": "command", "timeout": 5})
	}
	group["hooks"] = list
	if err := writeJSONAtomic(claude, doc); err != nil {
		t.Fatal(err)
	}
	before := contents(t, claude)
	run(1, "--undo")
	if out := run(0, "--undo", "--dry-run", "--harness", hosts); !strings.Contains(out, "would remove") || before != contents(t, claude) || !strings.Contains(contents(t, path), pkg) {
		t.Fatal(out)
	}
	for range 2 {
		run(0, "--undo", "--harness", hosts)
		if s := contents(t, claude); strings.Count(s, bin) != 2 || !strings.Contains(s, "/custom/") || !strings.Contains(s, "audit") {
			t.Fatal(s)
		}
		for _, rel := range []string{".codex/hooks.json", ".cursor/hooks.json", ".gemini/config/hooks.json"} {
			if s := contents(t, filepath.Join(home, rel)); strings.Contains(s, " enforce ") {
				t.Fatal(s)
			}
		}
		if s := contents(t, path); strings.Contains(s, pkg) || !strings.Contains(s, "other") || contents(t, bin) != "keep me" {
			t.Fatal(s)
		}
	}
}

func TestPartialProgressAndEditedOptions(t *testing.T) {
	home, path, run := setupCLI(t)
	fixture(t, filepath.Join(home, ".codex", "hooks.json"), `{"hooks":{"Stop":42}}`)
	out := run(1, "--harness", "claude,codex", "--json")
	if !json.Valid([]byte(out)) || !strings.Contains(out, "installed binary") || !strings.Contains(out, "configured Claude") || !strings.Contains(out, `"error": "configure codex`) {
		t.Fatal(out)
	}
	pkg, err := filepath.Abs("../../packages/opencode-megapowers")
	if err != nil {
		t.Fatal(err)
	}
	run(0, "--harness", "opencode", "--opencode-package", pkg)
	edited := strings.ReplaceAll(contents(t, path), `"mode": "ask"`, `"enabled": false`)
	fixture(t, path, edited)
	out = run(0, "--undo", "--harness", "opencode")
	if !strings.Contains(out, "manually remove") || !strings.Contains(out, "edited entry") || !strings.Contains(out, "only if the registration is gone") {
		t.Error(out)
	}
	if contents(t, path) != edited {
		t.Fatal("removed edited plugin")
	}
}
