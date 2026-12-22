package enforce

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestForegroundReceipts(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	startSession(t, "fg", repo)
	for _, out := range []string{"", "[INFO] BUILD SUCCESS", "# tests 10\n# fail 0", "Lint complete"} {
		postEdit(t, "fg", repo, "a.go")
		postBash(t, "fg", repo, "mvn test", map[string]any{"stdout": out, "stderr": "", "interrupted": false, "isImage": false})
		if resp, raw := stopHook(t, "fg", repo, "Done."); resp.Decision != "" {
			t.Errorf("%q should pass: %s", out, raw)
		}
	}
	for _, out := range []string{"--- PASS: TestRead/interrupted (0.01s)", "debug: context canceled", "Failure modes covered: 3", "Background task worker started", "Running in background mode"} {
		postEdit(t, "fg", repo, "a.go")
		postBash(t, "fg", repo, "mvn test", map[string]any{"stdout": out, "exit_code": 0})
		if resp, raw := stopHook(t, "fg", repo, "Done."); resp.Decision != "" {
			t.Errorf("%q should pass: %s", out, raw)
		}
	}
	for _, out := range []string{"FAIL pkg", "[INFO] BUILD FAILURE", "# fail 1", "Interrupted", "Command running in background with ID: x"} {
		postBash(t, "fg", repo, "mvn test", map[string]any{"stdout": out, "stderr": "", "interrupted": false, "isImage": false})
		if resp, _ := stopHook(t, "fg", repo, "Done."); resp.Decision != "block" {
			t.Errorf("%q should fail", out)
		}
		postBash(t, "fg", repo, "mvn test", passingBash)
	}
}

func TestReceiptUsesSessionRootForEdits(t *testing.T) {
	isolateTempDir(t)
	repo, scratch := newDirtyRepo(t), t.TempDir()
	const sid = "scratch-edit"
	startSession(t, sid, repo)
	postEdit(t, sid, scratch, "outside.go")
	postEdit(t, sid, scratch, filepath.Join(scratch, "outside.go"))
	if res, raw := stopHook(t, sid, repo, "Done."); res.Decision != "" {
		t.Fatalf("outside edit blocked repo: %s", raw)
	}
	// No git-visible file exists. Only the explicit tool event can catch it.
	postEdit(t, sid, scratch, filepath.Join(repo, "a", "main.go"))
	if res, raw := stopHook(t, sid, repo, "Done."); res.Decision != "block" || !strings.Contains(raw, "a/main.go") {
		t.Fatalf("in-repo edit lost: %s", raw)
	}
	postBash(t, sid, repo, "go test ./a", passingBash)
	if res, raw := stopHook(t, sid, repo, "Done."); res.Decision != "" {
		t.Fatalf("package check did not clear: %s", raw)
	}
}

func TestRunnerCorrections(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	if err := os.Mkdir(filepath.Join(repo, "b"), 0700); err != nil {
		t.Fatal(err)
	}
	startSession(t, "checks", repo)
	check := func(cmd string, exit int, blocked bool) {
		t.Helper()
		postBash(t, "checks", repo, cmd, map[string]any{"exit_code": exit})
		if resp, raw := stopHook(t, "checks", repo, "Done."); (resp.Decision == "block") != blocked {
			t.Errorf("%s exit %d: %s", cmd, exit, raw)
		}
	}
	postEdit(t, "checks", repo, "a/a.go")
	check("go vet ./b", 0, true)
	postEdit(t, "checks", repo, "a/a.go")
	check("go test -timeout 5m -count 1 -tags integration -run TestX ./a", 0, false)
	postEdit(t, "checks", repo, "a/a.go")
	postEdit(t, "checks", repo, "b/b.go")
	check("go test ./a && go test ./b", 0, false)
	check("go test ./...", 0, false)
	check("cd b && go test ./...", 1, true)
	check("go test ./a", 0, true)
	postBash(t, "checks", filepath.Join(repo, "b"), "go test ./...", passingBash)
	if resp, raw := stopHook(t, "checks", repo, "Done."); resp.Decision != "" {
		t.Errorf("same directory: %s", raw)
	}
	postEdit(t, "checks", repo, "b/b.go")
	check("cd missing && go test ./...", 0, true)
	check("cd b && go test ./...", 0, false)
	check("go test ./a", 1, true)
	check("go test ./...", 0, false)
	check("go vet ./a", 1, true)
	check("go test ./...", 0, true)
	check("go vet ./a", 0, false)
	check("go test -race ./a", 1, true)
	check("go test ./...", 0, true)
	check("go test -race ./a", 0, false)
	check("cd missing && go test ./...", 1, true)
	if err := os.Mkdir(filepath.Join(repo, "missing"), 0700); err != nil {
		t.Fatal(err)
	}
	check("cd missing && go test ./...", 0, false)
	postEdit(t, "checks", repo, "a/a.go")
	check("cd absent && npm test", 0, true)
	check("go test ./...", 0, false)
	check("go test -tags integration ./a", 1, true)
	check("go test ./...", 0, true)
	check("go test -tags integration ./a", 0, false)
}

func TestStrictGateCorrections(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	write := func(gate string) {
		if err := os.WriteFile(filepath.Join(repo, "blueprint.json"), []byte(`{"gates":{"required":`+gate+`},"verification_scopes":{"required":["."]}}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(`"make old"`)
	startSession(t, "strict", repo)
	postEdit(t, "strict", repo, "a/a.go")
	postBash(t, "strict", repo, "make old", map[string]any{"exit_code": 1})
	write(`["make","new"]`)
	postBash(t, "strict", repo, "make new", passingBash)
	if resp, raw := stopHook(t, "strict", repo, "Done."); resp.Decision != "" {
		t.Errorf("retired gate: %s", raw)
	}
	for _, cmd := range []string{"bash -c true", "eval true", "/bin/sh -lc true", "make 界"} {
		write(`"` + cmd + `"`)
		postBash(t, "strict", repo, cmd, passingBash)
		if resp, raw := stopHook(t, "strict", repo, "Done."); !strings.Contains(resp.Reason, "required") || !strings.Contains(resp.Reason, "invalid") {
			t.Errorf("%s: %s", cmd, raw)
		}
	}
	write(`"make old"`)
	postBash(t, "strict", repo, "make old", map[string]any{"exit_code": 1})
	if err := os.WriteFile(filepath.Join(repo, "blueprint.json"), []byte(`{"gates":`), 0600); err != nil {
		t.Fatal(err)
	}
	postBash(t, "strict", repo, "go test ./...", passingBash)
	if resp, raw := stopHook(t, "strict", repo, "Done."); resp.Decision != "" {
		t.Errorf("retired strict opt-in: %s", raw)
	}
}

func TestBlueprintAndWorkingDirLinks(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(repo, link); err != nil {
		t.Fatal(err)
	}
	startSession(t, "linked", link)
	if err := os.MkdirAll(filepath.Join(link, "sub"), 0700); err != nil {
		t.Fatal(err)
	}
	postEdit(t, "linked", filepath.Join(link, "sub"), filepath.Join(link, "sibling", "new.go"))
	postBash(t, "linked", repo, "go test ./sibling", passingBash)
	if resp, raw := stopHook(t, "linked", link, "Done."); resp.Decision != "" {
		t.Errorf("sibling path: %s", raw)
	}
	postEdit(t, "linked", link, filepath.Join(link, "a", "a.go"))
	postBash(t, "linked", repo, "go test ./a", passingBash)
	if resp, raw := stopHook(t, "linked", link, "Done."); resp.Decision != "" {
		t.Errorf("linked edit: %s", raw)
	}
	postEdit(t, "linked", repo, "a/a.go")
	postBash(t, "linked", link, "go test ./a", passingBash)
	if resp, raw := stopHook(t, "linked", link, "Done."); resp.Decision != "" {
		t.Errorf("linked command: %s", raw)
	}
	target := filepath.Join(t.TempDir(), "target")
	if err := os.WriteFile(target, []byte(`{"verification_scopes":null}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(repo, "blueprint.json")); err != nil {
		t.Fatal(err)
	}
	if loadVerificationScopes(repo) != nil {
		t.Error("followed symlink")
	}
}

func TestInterruptedLogAndCompoundIdentity(t *testing.T) {
	if !bashSucceeded(map[string]any{"exit_code": float64(0), "stdout": "canceled requests return an error"}, false) {
		t.Error("log line overrode exit 0")
	}
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	if err := os.MkdirAll(filepath.Join(repo, "b"), 0700); err != nil {
		t.Fatal(err)
	}
	startSession(t, "compound", repo)
	postEdit(t, "compound", repo, "b/test.go")
	postBash(t, "compound", repo, "cd b && ./custom-check && go test ./...", map[string]any{"exit_code": 1})
	postBash(t, "compound", repo, "go test ./...", passingBash)
	if resp, raw := stopHook(t, "compound", repo, "Done."); resp.Decision != "block" {
		t.Errorf("forgot custom check failure: %s", raw)
	}
}

func TestMarkdownGapDetails(t *testing.T) {
	for _, msg := range []string{"**NOT VERIFIED**: DB tests", "**NOT VERIFIED:**\n- API tests", "NOT VERIFIED:\n* DB tests"} {
		if !hasSpecificGap(msg) {
			t.Errorf("missed %q", msg)
		}
	}
	for _, msg := range []string{"**NOT VERIFIED:** none", "**NOT VERIFIED:**\n- none", "**NOT VERIFIED**: n/a"} {
		if hasSpecificGap(msg) {
			t.Errorf("accepted %q", msg)
		}
	}
}
