package enforce

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalPackageAndFailedChecks(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	startSession(t, "scope", repo)
	postEdit(t, "scope", repo, "a/a.go")
	postEdit(t, "scope", repo, "a/sub/b.go")
	check := func(cmd string, result any, blocked bool) {
		t.Helper()
		postBash(t, "scope", repo, cmd, result)
		if resp, raw := stopHook(t, "scope", repo, "Done."); (resp.Decision == "block") != blocked {
			t.Errorf("after %s (%v): %s", cmd, result, raw)
		}
	}
	check("go test ./b", passingBash, true)
	check("go test ./b -args ./...", passingBash, true)
	check("go test -race ./a -count=1", passingBash, true)
	check("go test ./a/...", passingBash, false)
	check("go test ./...", passingBash, false)
	check("go test ./...", map[string]any{"exit_code": 1}, true)
	check("go test ./a/...", passingBash, true)
	check("npm test", map[string]any{"exit_code": 1}, true)
	check("go test ./...", passingBash, true)
	check("npm test", passingBash, false)
	runHook(t, nil, map[string]any{"session_id": "scope", "cwd": repo, "hook_event_name": "PostToolUseFailure", "tool_name": "Bash", "tool_input": map[string]string{"command": "go test ./..."}, "error": "exit code 1", "tool_response": passingBash})
	check("go test ./b", passingBash, true)
	check("go test ./...", passingBash, false)
}

func TestStrictVerificationScopes(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	write := func(scopes string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(repo, "blueprint.json"), []byte(`{"gates":{"lint":["make","lint"],"unit":"go test ./a"},"verification_scopes":`+scopes+`}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(`{"lint":["."],"unit":["a"]}`)
	startSession(t, "strict", repo)
	edit := func(file string) { postEdit(t, "strict", repo, file) }
	pass := func(cmd string) { postBash(t, "strict", repo, cmd, passingBash) }
	want := func(missing string) {
		t.Helper()
		resp, raw := stopHook(t, "strict", repo, "Done. Ran `go test ./...`: passed.")
		if (resp.Decision == "block") != (missing != "") || !strings.Contains(resp.Reason, missing) {
			t.Errorf("want missing %q: %s", missing, raw)
		}
	}
	edit("a/a.go")
	pass("go test ./...")
	pass("make lint && true")
	pass("make lint --fast")
	want("lint")
	pass("make lint")
	want("unit")
	pass("go test ./a")
	want("")
	postBash(t, "strict", repo, "make lint", map[string]any{"exit_code": 1})
	pass("go test ./a")
	want("lint for a/a.go")
	pass("make lint")
	want("")
	edit("abc/b.go")
	pass("make lint")
	want("")
	edit("a/a.go")
	pass("go test ./a")
	want("lint")
	pass("make lint")
	want("")
	write(`{"unit":["a"]}`)
	pass("go test ./a")
	want("abc/b.go")
	for _, invalid := range []string{`{"missing":["."]}`, `{"unit":["../a"]}`, `{"unit":["a/*"]}`, `{"unit":"a"}`, `{"unit":[]}`, `null`, `{}`} {
		write(invalid)
		pass("go test ./...")
		want("verification_scopes")
	}
}

func TestPackageScopeRelativeToWorkingDirectory(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	sub := filepath.Join(repo, "sub")
	if err := os.Mkdir(sub, 0700); err != nil {
		t.Fatal(err)
	}
	startSession(t, "nested", repo)
	postEdit(t, "nested", sub, "./a/a.go")
	postBash(t, "nested", repo, "go test ./a", passingBash)
	if resp, raw := stopHook(t, "nested", repo, "Done."); !strings.Contains(resp.Reason, "sub/a/a.go") {
		t.Fatalf("wrong package: %s", raw)
	}
	postBash(t, "nested", sub, "go test ./a", passingBash)
	if resp, raw := stopHook(t, "nested", repo, "Done."); resp.Decision != "" {
		t.Fatalf("matching package: %s", raw)
	}
}

func TestSpecificGapsAndCodeExtensions(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	startSession(t, "gap", repo)
	postEdit(t, "gap", repo, "a.go")
	for _, id := range []string{"gap", ""} {
		for _, gap := range []string{"0 skipped", "blocked", "NOT VERIFIED", "NOT VERIFIED: none.", "NOT VERIFIED. Remaining: n/a", "NOT VERIFIED: <gap>", "NOT VERIFIED: skipped", "NOT VERIFIED: none. Done.", "NOT VERIFIED: <gap>; all set"} {
			if resp, _ := stopHook(t, id, repo, "Done, "+gap); resp.Decision != "block" {
				t.Errorf("session %q accepted %q", id, gap)
			}
		}
		for _, gap := range []string{"NOT VERIFIED: integration tests", "NOT VERIFIED. Remaining: ./a tests"} {
			if resp, raw := stopHook(t, id, repo, "Done. "+gap); resp.Decision == "block" {
				t.Errorf("session %q rejected %q: %s", id, gap, raw)
			}
		}
	}
	for _, ext := range strings.Fields("java kt kts css scss html vue svelte cs fs vb rb ex exs groovy scala clj swift mjs cjs mts cts") {
		if !isCodeFile("src/file." + ext) {
			t.Errorf("missed %s", ext)
		}
	}
}

func TestSingleArgumentEval(t *testing.T) {
	for _, cmd := range []string{"git commit --no-verify", "git push --force", "git status"} {
		direct, _ := runPreToolUseShell(t, cmd)
		eval, _ := runPreToolUseShell(t, "eval '"+cmd+"'")
		if isDenied(direct) != isDenied(eval) {
			t.Errorf("eval differs for %q", cmd)
		}
	}
}
