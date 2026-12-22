package doctor

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lawzava/megapowers/internal/brand"
)

func TestDoctorReceiptUpgrade(t *testing.T) {
	home, repo := t.TempDir(), t.TempDir()
	dir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	entry := `[{"matcher":"Bash","hooks":[{"type":"command","command":"/bin/megapowers enforce --mode post-tool-use --ask"}]}]`
	for _, tc := range []struct {
		failure string
		legacy  bool
	}{
		{`[]`, true}, {strings.Replace(entry, `"Bash"`, `"Write"`, 1), true}, {entry, false},
	} {
		if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"hooks":{"PostToolUse":`+entry+`,"PostToolUseFailure":`+tc.failure+`}}`), 0600); err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		rep := Inspect(repo, home)
		FormatText(&out, rep)
		if rep.LiveVerified || strings.Contains(out.String(), "missing PostToolUseFailure") != tc.legacy || !strings.Contains(out.String(), "runtime") {
			t.Errorf("legacy=%t: %s", tc.legacy, out.String())
		}
	}
}

func TestDoctorOnlyClaimsConfiguration(t *testing.T) {
	home, repo := t.TempDir(), t.TempDir()
	pkg, err := filepath.Abs("../../packages/opencode-megapowers")
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, ".config", "opencode")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ options, detail string }{
		{`{"enabled":false}`, "disabled"},
		{`{"mode":"advisory"}`, "advisory"},
	} {
		if err := os.WriteFile(filepath.Join(dir, "opencode.json"), []byte(`{"plugins":[{"package":"`+pkg+`","options":`+tc.options+`}]}`), 0600); err != nil {
			t.Fatal(err)
		}
		var out bytes.Buffer
		Run([]string{"--repo", repo, "--home", home, "--json"}, &out, &out)
		if !strings.Contains(out.String(), `"live_verified": false`) || !strings.Contains(out.String(), tc.detail) {
			t.Errorf("missing config scope or %s: %s", tc.detail, out.String())
		}
	}
}

func TestDoctorScopedGuidance(t *testing.T) {
	home, repo := t.TempDir(), t.TempDir()
	for _, s := range []string{"", "[]"} {
		if s != "" {
			path := filepath.Join(home, ".config", "opencode", "opencode.json")
			if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(`{"plugins":`+s+`}`), 0600); err != nil {
				t.Fatal(err)
			}
		}
		var out bytes.Buffer
		FormatText(&out, Inspect(repo, home))
		if !strings.Contains(out.String(), "--opencode-package") || strings.Contains(out.String(), "`megapowers init`") {
			t.Errorf("missing scoped guidance: %s", out.String())
		}
	}
}

func TestDoctorDetectsRelativeAndMissingHooks(t *testing.T) {
	home := t.TempDir()
	repo := t.TempDir()

	// Missing binary + relative Claude hook -> warnings.
	if err := os.MkdirAll(filepath.Join(home, ".claude"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".claude", "settings.json"), []byte(`{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"megapowers-enforce --mode stop"}]}]}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	rep := Inspect(repo, home)
	if rep.Warnings < 2 {
		t.Fatalf("expected >=2 warnings (missing binary + relative hook), got %+v", rep)
	}

	// Install binary + absolute path hook -> zero warnings.
	bin := brand.CLIBinaryPath(home)
	if err := os.MkdirAll(filepath.Dir(bin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	settings := map[string]any{
		"hooks": map[string]any{
			"Stop": []any{
				map[string]any{
					"hooks": []any{
						map[string]any{"type": "command", "command": bin + " enforce --mode stop --ask"},
					},
				},
			},
		},
	}
	raw, _ := json.Marshal(settings)
	if err := os.WriteFile(filepath.Join(home, ".claude", "settings.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	var out, errBuf bytes.Buffer
	code := Run([]string{"--repo", repo, "--home", home, "--json"}, &out, &errBuf)
	if code != 0 {
		t.Fatalf("Run code=%d stderr=%q", code, errBuf.String())
	}
	var clean Report
	if err := json.Unmarshal(out.Bytes(), &clean); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if clean.Warnings != 0 {
		t.Fatalf("expected 0 warnings after absolute hook + binary, got %+v", clean)
	}
	if !strings.Contains(out.String(), "stop=ask") {
		t.Errorf("missing configured mode: %s", out.String())
	}

	// F12: unrelated mention of opencode-megapowers outside plugin/plugins array must NOT report ok,
	// and a command field outside "hooks" (e.g. statusLine) must NOT count as wired Claude hooks.
	if err := os.MkdirAll(filepath.Join(home, ".config", "opencode"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".config", "opencode", "opencode.json"), []byte(`{"notes":"consider opencode-megapowers later","plugin":[]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".claude", "settings.json"), []byte(`{"statusLine":{"command":"`+filepath.ToSlash(bin)+` enforce --mode stop"},"hooks":{}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	repOC := Inspect(repo, home)
	for _, c := range repOC.Checks {
		if c.Name == "opencode-plugin" && c.Status == "ok" {
			t.Fatalf("F12: unrelated JSON field containing opencode-megapowers must not report ok: %+v", c)
		}
		if c.Name == "claude-hooks" && c.Status == "ok" {
			t.Fatalf("F12: command outside hooks object must not report claude-hooks ok: %+v", c)
		}
	}
}

func TestDoctorDetectsLocalOpenCodePluginDirectory(t *testing.T) {
	repo := t.TempDir()
	home := t.TempDir()
	pluginDir := filepath.Join(home, ".config", "opencode", "plugins", "opencode-megapowers-enforce")
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".config", "opencode", "opencode.json"), []byte(`{"plugins":[]}`), 0o644); err != nil {
		t.Fatal(err)
	}

	assertStatus := func(label, want string) {
		t.Helper()
		rep := Inspect(repo, home)
		for _, c := range rep.Checks {
			if c.Name == "opencode-plugin" {
				if c.Status != want {
					t.Fatalf("%s: expected opencode-plugin %q, got %+v", label, want, c)
				}
				return
			}
		}
		t.Fatalf("%s: opencode-plugin check missing: %+v", label, rep)
	}

	// Empty plugin dir must not report ok.
	assertStatus("empty dir", "info")

	// Stub file without package.json or enforcement reference must not report ok.
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte("export default {};\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("stub without manifest", "info")

	// Valid manifest + dangling symlink target must not report ok.
	if err := os.Remove(filepath.Join(pluginDir, "server.js")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(pluginDir, "missing.js"), filepath.Join(pluginDir, "server.js")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pluginDir, "package.json"), []byte(`{"name":"opencode-megapowers-enforce","type":"module","exports":{"./server":"./server.js"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("dangling entrypoint symlink", "info")

	// Comment-only stub must not report ok.
	if err := os.Remove(filepath.Join(pluginDir, "server.js")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte("// export default megapowers-enforce\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("comment-only stub", "info")

	// Wrapper importing a missing local enforcement module (single-line and multiline) must not report ok.
	wrapper := "import { createMegapowersEnforceV2Plugin } from \"./megapowers-enforce.mjs\";\nexport default createMegapowersEnforceV2Plugin({ mode: \"ask\" });\n"
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(wrapper), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("missing imported enforcement module", "info")

	multilineMissing := "import {\n  createMegapowersEnforceV2Plugin,\n} from \"./megapowers-enforce.mjs\";\nexport default createMegapowersEnforceV2Plugin({ mode: \"ask\" });\n"
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(multilineMissing), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("multiline missing imported enforcement module", "info")

	multilineRequireMissing := "const m = require(\n  \"./megapowers-enforce.mjs\"\n);\nmodule.exports = m;\n"
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(multilineRequireMissing), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("multiline missing require", "info")

	// Re-export from unrelated module plus string literal mentioning brand must not report ok.
	reexportFake := "export { plugin } from \"./unrelated.js\";\nexport const note = 'from \"opencode-megapowers\" megapowers-enforce';\n"
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(reexportFake), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("re-export plus brand string literal", "info")

	// String literal alone containing `from "opencode-megapowers"` must not report ok.
	stringOnlyFake := "export default 'from \"opencode-megapowers\"';\n"
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(stringOnlyFake), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("string literal spoofing import", "info")

	// Regex literal containing `export default megapowersEnforce` (including after control-flow `)`) must not report ok.
	regexOnlyFake := "const note = /export default megapowersEnforce/;\n"
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(regexOnlyFake), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("regex literal spoofing export", "info")

	condRegexFake := "if (true) /export default megapowersEnforce/.test(\"\");\n"
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(condRegexFake), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("control-flow regex literal spoofing export", "info")

	// Division after numeric literal or member call named after a keyword must not swallow a subsequent export.
	divBeforeExport := "const n = 6 / 2; export default function megapowersEnforce() { return {}; }\n"
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(divBeforeExport), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("division before self-contained export", "ok")

	memberCallDiv := "const n = obj.if() / 2; export default function megapowersEnforce() { return {}; }\n"
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(memberCallDiv), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("member call division before self-contained export", "ok")

	privMemberCallDiv := "const n = obj.#if() / 2; export default function megapowersEnforce() { return {}; }\n"
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(privMemberCallDiv), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("private member call division before self-contained export", "ok")

	// Broken ./server export must not fall back to an unrelated ./docs export or main.
	if err := os.WriteFile(filepath.Join(pluginDir, "megapowers-enforce.mjs"), []byte("export function createMegapowersEnforceV2Plugin() { return {}; }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(multilineRequireMissing), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("multiline require with existing target", "ok")

	if err := os.WriteFile(filepath.Join(pluginDir, "server.js"), []byte(wrapper), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pluginDir, "docs.js"), []byte(wrapper), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pluginDir, "package.json"), []byte(`{"name":"opencode-megapowers-enforce","type":"module","main":"./server.js","exports":{"./server":"./missing.js","./docs":"./docs.js"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("broken ./server with valid ./docs and main", "info")

	// Malformed exports (non-string, non-map, or explicit null) must not fall back to main.
	if err := os.WriteFile(filepath.Join(pluginDir, "package.json"), []byte(`{"name":"opencode-megapowers-enforce","type":"module","main":"./server.js","exports":42}`), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("malformed numeric exports", "info")

	if err := os.WriteFile(filepath.Join(pluginDir, "package.json"), []byte(`{"name":"opencode-megapowers-enforce","type":"module","main":"./server.js","exports":null}`), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("explicit null exports", "info")

	// Unrelated-only exports map falls back to valid main.
	if err := os.WriteFile(filepath.Join(pluginDir, "package.json"), []byte(`{"name":"opencode-megapowers-enforce","type":"module","main":"./server.js","exports":{"./docs":"./docs.js"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("unrelated ./docs export falls back to valid main", "ok")

	// Real wrapper package with valid ./server entrypoint and resolvable dependency reports ok.
	if err := os.WriteFile(filepath.Join(pluginDir, "package.json"), []byte(`{"name":"opencode-megapowers-enforce","type":"module","exports":{"./server":"./server.js"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("valid wrapper package", "ok")

	// Malformed opencode.json still warns even when local plugin exists.
	if err := os.WriteFile(filepath.Join(home, ".config", "opencode", "opencode.json"), []byte(`{invalid`), 0o644); err != nil {
		t.Fatal(err)
	}
	assertStatus("malformed opencode.json", "warn")
}

func TestDoctorDetectsAntigravityHooks(t *testing.T) {
	repo := t.TempDir()
	home := t.TempDir()
	bin := brand.CLIBinaryPath(home)
	if err := os.MkdirAll(filepath.Dir(bin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	agyDir := filepath.Join(home, ".gemini", "config")
	if err := os.MkdirAll(agyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	hooksPath := filepath.Join(agyDir, "hooks.json")
	bSlash := filepath.ToSlash(bin)

	assertAgyStatus := func(label, want string) {
		t.Helper()
		rep := Inspect(repo, home)
		for _, c := range rep.Checks {
			if c.Name == "antigravity-hooks" {
				if c.Status != want {
					t.Fatalf("%s: expected antigravity-hooks %q, got %+v", label, want, c)
				}
				return
			}
		}
		t.Fatalf("%s: antigravity-hooks check missing: %+v", label, rep)
	}

	// Disabled megapowers hook -> info.
	disabled := `{"megapowers":{"enabled":false,"Stop":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop"}]}}`
	if err := os.WriteFile(hooksPath, []byte(disabled), 0o644); err != nil {
		t.Fatal(err)
	}
	assertAgyStatus("disabled entry", "info")

	// F5: Malformed grouped Stop -> warn.
	malformedStop := `{"megapowers":{"Stop":[{"matcher":"*","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop"}]}]}}`
	if err := os.WriteFile(hooksPath, []byte(malformedStop), 0o644); err != nil {
		t.Fatal(err)
	}
	assertAgyStatus("malformed grouped Stop", "warn")

	// F5: Malformed flat PreToolUse -> warn.
	malformedPre := `{"megapowers":{"PreToolUse":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use"}]}}`
	if err := os.WriteFile(hooksPath, []byte(malformedPre), 0o644); err != nil {
		t.Fatal(err)
	}
	assertAgyStatus("malformed flat PreToolUse", "warn")

	// F5: Partial install (missing SessionStart and PreToolUse edit guard) -> warn.
	partial := `{"megapowers":{"PreToolUse":[{"matcher":"run_command","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use"}]}],"PostToolUse":[{"matcher":"run_command","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use"}]}],"Stop":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop"}]}}`
	if err := os.WriteFile(hooksPath, []byte(partial), 0o644); err != nil {
		t.Fatal(err)
	}
	assertAgyStatus("partial missing SessionStart and PreToolUse edit", "warn")

	// F5: Missing matcher or unsupported handler type -> warn.
	missingMatcher := `{"megapowers":{"SessionStart":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode session-start"}],"PreToolUse":[{"hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use"}]}],"PostToolUse":[{"matcher":"run_command","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use"}]}],"Stop":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop"}]}}`
	if err := os.WriteFile(hooksPath, []byte(missingMatcher), 0o644); err != nil {
		t.Fatal(err)
	}
	assertAgyStatus("missing matcher in PreToolUse", "warn")

	badType := `{"megapowers":{"SessionStart":[{"type":"http","command":"` + bSlash + ` enforce --harness antigravity --mode session-start"}],"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use"}]}],"PostToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use"}]}],"Stop":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop"}]}}`
	if err := os.WriteFile(hooksPath, []byte(badType), 0o644); err != nil {
		t.Fatal(err)
	}
	assertAgyStatus("invalid handler type", "warn")

	// F5: Non-matching regex selector (e.g. "not_run_command" or PostToolUse "view_file") -> warn.
	nonMatching := `{"megapowers":{"SessionStart":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode session-start"}],"PreToolUse":[{"matcher":"not_run_command","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use"}]},{"matcher":"edit_file|write_file","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode bar-guard"}]}],"PostToolUse":[{"matcher":"view_file","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use"}]}],"Stop":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop"}]}}`
	if err := os.WriteFile(hooksPath, []byte(nonMatching), 0o644); err != nil {
		t.Fatal(err)
	}
	assertAgyStatus("non-matching regex selectors", "warn")

	// F5: Missing edit aliases (only edit_file|write_file without write_to_file/replace_file_content/multi_replace_file_content) -> warn.
	missingAliases := `{"megapowers":{"SessionStart":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode session-start"}],"PreToolUse":[{"matcher":"run_command","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use --ask"}]},{"matcher":"edit_file|write_file","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode bar-guard --ask"}]}],"PostToolUse":[{"matcher":"run_command|edit_file|write_file","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use --ask"}]}],"Stop":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop --ask"}]}}`
	if err := os.WriteFile(hooksPath, []byte(missingAliases), 0o644); err != nil {
		t.Fatal(err)
	}
	assertAgyStatus("missing edit aliases", "warn")

	// F5: Complete coverage split across separate edit and write groups -> ok.
	complete := `{"agy-hooks":{"Stop":[{"type":"command","command":"/usr/local/bin/agy-hooks stop"}]},"megapowers":{"SessionStart":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode session-start"}],"PreToolUse":[{"matcher":"run_command","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode pre-tool-use --ask"}]},{"matcher":"edit_file|replace_file_content|multi_replace_file_content","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode bar-guard --ask"}]},{"matcher":"write_file|write_to_file","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode bar-guard --ask"}]}],"PostToolUse":[{"matcher":"run_command","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use --ask"}]},{"matcher":"edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content","hooks":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode post-tool-use --ask"}]}],"Stop":[{"type":"command","command":"` + bSlash + ` enforce --harness antigravity --mode stop --ask"}]}}`
	if err := os.WriteFile(hooksPath, []byte(complete), 0o644); err != nil {
		t.Fatal(err)
	}
	assertAgyStatus("complete valid split hooks", "ok")
}
