package doctor

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/lawzava/megapowers/internal/brand"
)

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
