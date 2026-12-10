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
