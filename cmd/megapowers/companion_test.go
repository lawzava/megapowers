package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lawzava/megapowers/internal/brand"
)

func TestCompanionCommandsWithoutPATHOrBlueprint(t *testing.T) {
	home := filepath.Join(t.TempDir(), "home with spaces")
	repo := filepath.Join(t.TempDir(), "target repo")
	bin := brand.CLIBinaryPath(home)
	for _, dir := range []string{repo, filepath.Dir(bin)} {
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
	}
	if out, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	var base string
	for _, args := range [][]string{{"init", "-q"}, {"mktree"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir, cmd.Env = repo, []string{"HOME=" + home, "GIT_CONFIG_NOSYSTEM=1"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		base = strings.TrimSpace(string(out))
	}
	if err := os.WriteFile(filepath.Join(repo, "example.md"), []byte("x\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"ready": "Grade F", "factory": `"tier": 0`} {
		raw, err := os.ReadFile("../../plugins/megapowers-factory/commands/" + name + ".md")
		if err != nil {
			t.Fatal(err)
		}
		_, body, ok := strings.Cut(string(raw), "```sh\n")
		if !ok {
			t.Errorf("%s has no runnable shell example", name)
			continue
		}
		script, _, _ := strings.Cut(body, "```")
		cmd := exec.Command("/bin/sh", "-c", script)
		cmd.Dir, cmd.Env = repo, []string{"HOME=" + home, "PATH=/usr/bin:/bin", "base_ref=" + base, "changed_lines=1", "MEGAPOWERS_BIN=/nonexistent/cli"}
		if out, err := cmd.CombinedOutput(); err != nil || !strings.Contains(string(out), want) {
			t.Errorf("%s: %v: %s", name, err, out)
		}
		if name == "factory" {
			path := filepath.Join(repo, "blueprint.json")
			if err := os.WriteFile(path, []byte("{broken"), 0600); err != nil {
				t.Fatal(err)
			}
			bad := exec.Command("/bin/sh", "-c", script)
			bad.Dir, bad.Env = repo, cmd.Env
			if out, err := bad.CombinedOutput(); err == nil || !strings.Contains(string(out), "project blueprint.json") {
				t.Errorf("must stop on broken policy: %s", out)
			}
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
		}
		missing := exec.Command("/bin/sh", "-c", script)
		missing.Dir, missing.Env = repo, []string{"HOME=" + t.TempDir(), "PATH=/nonexistent"}
		if out, err := missing.CombinedOutput(); err == nil || !strings.Contains(string(out), "binary missing") {
			t.Errorf("must report missing CLI: %s", out)
		}
	}
}
