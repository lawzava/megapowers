package scopecheck

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func initTestRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	git("init", "-q", "-b", "main")
	git("config", "user.email", "test@example.com")
	git("config", "user.name", "Test")
	if err := os.MkdirAll(filepath.Join(dir, "pkg", "a"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "pkg", "a", "a.go"), []byte("package a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	git("add", ".")
	git("commit", "-q", "-m", "init")
	return dir
}

func TestScopeCheckOwnedAndOutside(t *testing.T) {
	repo := initTestRepo(t)
	// Modify owned file and create owned untracked file.
	if err := os.WriteFile(filepath.Join(repo, "pkg", "a", "a.go"), []byte("package a\nfunc X(){}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "pkg", "a", "new.go"), []byte("package a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, errBuf bytes.Buffer
	code := Run([]string{"--worktree", repo, "--base", "main", "--owned", "pkg/a/**"}, &out, &errBuf)
	if code != 0 {
		t.Fatalf("expected exit 0, got %d stdout=%q stderr=%q", code, out.String(), errBuf.String())
	}
	if !strings.Contains(out.String(), "scopecheck: 2 changed, 0 outside") {
		t.Fatalf("unexpected stdout: %q", out.String())
	}

	// Touch an outside file -> exit 3.
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("changed\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errBuf.Reset()
	code = Run([]string{"--worktree", repo, "--base", "main", "--owned", "pkg/a/**", "--json"}, &out, &errBuf)
	if code != 3 {
		t.Fatalf("expected exit 3, got %d stdout=%q stderr=%q", code, out.String(), errBuf.String())
	}
	var rep Report
	if err := json.Unmarshal(out.Bytes(), &rep); err != nil {
		t.Fatalf("invalid json: %v\n%s", err, out.String())
	}
	if rep.Changed != 3 || len(rep.Outside) != 1 || rep.Outside[0] != "README.md" {
		t.Fatalf("unexpected report: %+v", rep)
	}
}

func TestScopeCheckRenameChecksBothEndpoints(t *testing.T) {
	repo := initTestRepo(t)
	cmd := exec.Command("git", "-C", repo, "mv", "README.md", "pkg/a/README.md")
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git mv: %v: %s", err, out)
	}
	var out, errBuf bytes.Buffer
	code := Run([]string{"--worktree", repo, "--base", "main", "--owned", "pkg/a/**"}, &out, &errBuf)
	if code != 3 || !strings.Contains(out.String(), "outside\tREADME.md") {
		t.Fatalf("rename from outside must fail with exit 3, got code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}
}

func TestScopeCheckFromSubdirectoryCatchesSiblingUntrackedFiles(t *testing.T) {
	repo := initTestRepo(t)
	// Untracked file at repo root while scopecheck is run from nested pkg/a subdir.
	if err := os.WriteFile(filepath.Join(repo, "leak.go"), []byte("package root\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	sub := filepath.Join(repo, "pkg", "a")
	var out, errBuf bytes.Buffer
	code := Run([]string{"--worktree", sub, "--base", "main", "--owned", "pkg/a/**"}, &out, &errBuf)
	if code != 3 || !strings.Contains(out.String(), "outside\tleak.go") {
		t.Fatalf("subdir scopecheck must catch repo-root untracked leak.go, got code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}
}

func TestScopeCheckCatchesDirtySubmoduleEvenWithIgnoreDirty(t *testing.T) {
	repo := initTestRepo(t)
	subSrc := t.TempDir()
	runGit := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git -C %s %v: %v: %s", dir, args, err, out)
		}
	}
	runGit(subSrc, "init", "-q", "-b", "main")
	runGit(subSrc, "config", "user.email", "test@example.com")
	runGit(subSrc, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(subSrc, "lib.go"), []byte("package lib\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(subSrc, "add", "lib.go")
	runGit(subSrc, "commit", "-q", "-m", "sub init")

	runGit(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subSrc, "vendor/sub")
	runGit(repo, "config", "-f", ".gitmodules", "submodule.vendor/sub.ignore", "dirty")
	runGit(repo, "add", ".gitmodules", "vendor/sub")
	runGit(repo, "commit", "-q", "-m", "add submodule")

	// Dirty the submodule worktree.
	if err := os.WriteFile(filepath.Join(repo, "vendor", "sub", "untracked.go"), []byte("package lib\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, errBuf bytes.Buffer
	code := Run([]string{"--worktree", repo, "--base", "main", "--owned", "pkg/a/**"}, &out, &errBuf)
	if code != 3 || !strings.Contains(out.String(), "outside\tvendor/sub") {
		t.Fatalf("dirty submodule with ignore=dirty must fail scope check, got code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}

	// F8: Committed gitlink advance with ignore=all and clean submodule must still fail scope check against base.
	if err := os.Remove(filepath.Join(repo, "vendor", "sub", "untracked.go")); err != nil {
		t.Fatal(err)
	}
	runGit(repo, "config", "-f", ".gitmodules", "submodule.vendor/sub.ignore", "all")
	runGit(repo, "add", ".gitmodules")
	runGit(repo, "commit", "-q", "-m", "ignore all")
	runGit(repo, "branch", "sub-base")

	if err := os.WriteFile(filepath.Join(repo, "vendor", "sub", "lib.go"), []byte("package lib\nfunc V2(){}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(filepath.Join(repo, "vendor", "sub"), "config", "user.email", "test@example.com")
	runGit(filepath.Join(repo, "vendor", "sub"), "config", "user.name", "Test")
	runGit(filepath.Join(repo, "vendor", "sub"), "add", "lib.go")
	runGit(filepath.Join(repo, "vendor", "sub"), "commit", "-q", "-m", "advance sub")
	// Stage the gitlink directly so newer Git versions (e.g. 2.56+) do not skip
	// `git add vendor/sub` when submodule.vendor/sub.ignore=all is set.
	revCmd := exec.Command("git", "-C", filepath.Join(repo, "vendor", "sub"), "rev-parse", "HEAD")
	revOut, err := revCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("rev-parse sub HEAD: %v: %s", err, revOut)
	}
	subSHA := strings.TrimSpace(string(revOut))
	runGit(repo, "update-index", "--cacheinfo", "160000,"+subSHA+",vendor/sub")
	runGit(repo, "commit", "-q", "-m", "update gitlink")

	out.Reset()
	errBuf.Reset()
	code = Run([]string{"--worktree", repo, "--base", "sub-base", "--owned", "pkg/a/**"}, &out, &errBuf)
	if code != 3 || !strings.Contains(out.String(), "outside\tvendor/sub") {
		t.Fatalf("F8: committed gitlink advance with ignore=all must fail scope check, got code=%d out=%q err=%q", code, out.String(), errBuf.String())
	}
}
