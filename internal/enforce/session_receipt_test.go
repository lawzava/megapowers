package enforce

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

type testReceipt struct {
	BaselineCaptured   bool              `json:"baseline_captured"`
	ModifiedCodeFiles  []string          `json:"modified_code_files"`
	VerificationFresh  bool              `json:"verification_fresh"`
	LastGateCmd        string            `json:"last_gate_cmd"`
	LastGateAt         string            `json:"last_gate_at"`
	BaselineDirtyFiles map[string]string `json:"baseline_dirty_files"`
}

func isolateTempDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	return dir
}

func newDirtyRepo(t *testing.T) string {
	t.Helper()
	repo := t.TempDir()
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	git("init", "-q")
	git("config", "user.name", "tester")
	git("config", "user.email", "tester@example.com")
	// Pre-existing dirty code file the session never touched.
	if err := os.WriteFile(filepath.Join(repo, "legacy.go"), []byte("package app\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return repo
}

func runHook(t *testing.T, args []string, payload map[string]any) (hookResponse, string) {
	t.Helper()
	raw, _ := json.Marshal(payload)
	var stdout, stderr bytes.Buffer
	if code := run(args, bytes.NewReader(raw), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	var resp hookResponse
	if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON %q: %v", stdout.String(), err)
	}
	return resp, stdout.String()
}

func postEdit(t *testing.T, session, cwd, file string) {
	t.Helper()
	runHook(t, []string{"--mode", "post-tool-use"}, map[string]any{
		"hook_event_name": "PostToolUse",
		"session_id":      session,
		"cwd":             cwd,
		"tool_name":       "Edit",
		"tool_input":      map[string]any{"file_path": file, "old_string": "a", "new_string": "b"},
		"tool_response":   map[string]any{"filePath": file, "success": true},
	})
}

// startSession runs the pre-execution SessionStart hook, which captures the baseline.
func startSession(t *testing.T, session, cwd string) {
	t.Helper()
	runHook(t, []string{"--mode", "session-start"}, map[string]any{"hook_event_name": "SessionStart", "session_id": session, "cwd": cwd})
}

func postBash(t *testing.T, session, cwd, cmd string, response any) {
	t.Helper()
	payload := map[string]any{
		"hook_event_name": "PostToolUse",
		"session_id":      session,
		"cwd":             cwd,
		"tool_name":       "Bash",
		"tool_input":      map[string]any{"command": cmd},
	}
	if response != nil {
		payload["tool_response"] = response
	}
	runHook(t, []string{"--mode", "post-tool-use"}, payload)
}

func stopHook(t *testing.T, session, cwd, msg string) (hookResponse, string) {
	t.Helper()
	payload := map[string]any{
		"hook_event_name":        "Stop",
		"cwd":                    cwd,
		"last_assistant_message": msg,
		"stop_hook_active":       false,
	}
	if session != "" {
		payload["session_id"] = session
	}
	return runHook(t, []string{"--mode", "stop"}, payload)
}

// testReceiptDir is the private per-user receipt directory under tmp.
func testReceiptDir(tmp string) string {
	return filepath.Join(tmp, fmt.Sprintf("megapowers-enforce-%d", os.Getuid()))
}

func readTestReceipt(t *testing.T, tmp, session string) testReceipt {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(testReceiptDir(tmp), "megapowers-enforce-session-"+session+".json"))
	if err != nil {
		t.Fatalf("read receipt: %v", err)
	}
	var r testReceipt
	if err := json.Unmarshal(data, &r); err != nil {
		t.Fatalf("decode receipt %s: %v", data, err)
	}
	return r
}

var passingBash = map[string]any{"stdout": "ok  \tpkg\t0.1s", "stderr": "", "interrupted": false, "isImage": false}

func TestModeHelpListsEverySupportedMode(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run([]string{"-h"}, bytes.NewReader(nil), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d", code)
	}
	for _, mode := range []string{"pre-tool-use", "post-tool-use", "bar-guard", "post-edit-bar-guard", "stop", "post-compact", "session-start"} {
		if !strings.Contains(stderr.String(), mode) {
			t.Fatalf("--mode help lacks %q: %s", mode, stderr.String())
		}
	}
}

func TestInferredPostToolUseRecordsReceiptAndKeepsBarGuardDiagnostics(t *testing.T) {
	tmp := isolateTempDir(t)
	resp, raw := runHook(t, nil, map[string]any{
		"hook_event_name": "PostToolUse",
		"session_id":      "infer-1",
		"tool_name":       "Edit",
		"tool_input":      map[string]any{"file_path": "pkg/a_test.go", "new_string": "t.Skip(\"x\")"},
	})
	if resp.HookSpecificOutput == nil || resp.HookSpecificOutput.HookEventName != "PostToolUse" || !strings.Contains(resp.HookSpecificOutput.AdditionalContext, "skipped") || resp.Decision != "" {
		t.Fatalf("expected post-edit bar-guard diagnostics, got %s", raw)
	}
	r := readTestReceipt(t, tmp, "infer-1")
	if len(r.ModifiedCodeFiles) != 1 || r.ModifiedCodeFiles[0] != "pkg/a_test.go" || r.VerificationFresh {
		t.Fatalf("unexpected receipt %+v", r)
	}
}

func TestSessionReceiptAllowsStopInDirtyWorktreeWithoutSessionCodeEdits(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	startSession(t, "s-clean", repo)
	postBash(t, "s-clean", repo, "ls -la", passingBash)
	postEdit(t, "s-clean", repo, filepath.Join(repo, "README.md"))
	if resp, raw := stopHook(t, "s-clean", repo, "Done."); resp.Decision == "block" {
		t.Fatalf("session without code edits must not block on pre-existing dirt: %s", raw)
	}
	// Without a receipt (unknown session or no session id), the git fallback still blocks.
	for _, session := range []string{"", "s-unknown"} {
		if resp, raw := stopHook(t, session, repo, "Done."); resp.Decision != "block" || !strings.Contains(resp.Reason, "legacy.go") {
			t.Fatalf("session=%q expected git fallback block, got %s", session, raw)
		}
	}
}

func TestSessionReceiptStaleRejectsProseOnlyReceipts(t *testing.T) {
	tmp := isolateTempDir(t)
	repo := newDirtyRepo(t)
	startSession(t, "s-stale", repo)
	postEdit(t, "s-stale", repo, "app.go")
	for _, msg := range []string{
		"Done. Ran `go test ./...`: passed.",
		"All set; go test ./... passed",
		"Fixed and ran make test: passed.",
	} {
		resp, raw := stopHook(t, "s-stale", repo, msg)
		if resp.Decision != "block" || !strings.Contains(resp.Reason, "app.go") || strings.Contains(resp.Reason, "legacy.go") {
			t.Fatalf("msg=%q expected stale-receipt block naming only app.go, got %s", msg, raw)
		}
	}
	for _, msg := range []string{"NOT VERIFIED: app.go edited, tests not run.", "I edited app.go; next I will look at the handler."} {
		if resp, raw := stopHook(t, "s-stale", repo, msg); resp.Decision == "block" {
			t.Fatalf("msg=%q should pass (gap or no completion claim), got %s", msg, raw)
		}
	}
	if resp, raw := runHook(t, []string{"--mode", "stop", "--ask"}, map[string]any{
		"hook_event_name": "Stop", "session_id": "s-stale", "cwd": repo, "last_assistant_message": "Done.",
	}); resp.Decision != "" || resp.HookSpecificOutput == nil || !strings.Contains(resp.HookSpecificOutput.AdditionalContext, "app.go") {
		t.Fatalf("expected --ask stop to warn without blocking, got %s", raw)
	}
	if r := readTestReceipt(t, tmp, "s-stale"); r.VerificationFresh {
		t.Fatalf("receipt must stay stale: %+v", r)
	}
}

func TestSessionReceiptFreshAfterPassingGateThenStaleAfterNextEdit(t *testing.T) {
	tmp := isolateTempDir(t)
	repo := newDirtyRepo(t)
	startSession(t, "s-fresh", repo)
	postEdit(t, "s-fresh", repo, "app.go")
	postBash(t, "s-fresh", repo, "go test ./...", passingBash)
	r := readTestReceipt(t, tmp, "s-fresh")
	if !r.VerificationFresh || r.LastGateCmd != "go test ./..." || r.LastGateAt == "" {
		t.Fatalf("expected fresh receipt, got %+v", r)
	}
	if resp, raw := stopHook(t, "s-fresh", repo, "Done."); resp.Decision == "block" {
		t.Fatalf("fresh gate must allow stop, got %s", raw)
	}
	postEdit(t, "s-fresh", repo, "other.ts")
	resp, raw := stopHook(t, "s-fresh", repo, "Done.")
	if resp.Decision != "block" || !strings.Contains(resp.Reason, "other.ts") || strings.Contains(resp.Reason, "app.go") {
		t.Fatalf("edit after gate must block and name only unverified other.ts, got %s", raw)
	}
}

func TestSessionReceiptIgnoresFailingOrUnprovenBashResults(t *testing.T) {
	cases := []struct {
		name     string
		cmd      string
		response any
	}{
		{"exit_code 1", "go test ./...", map[string]any{"stdout": "", "exit_code": 1}},
		{"exitCode 2", "go test ./...", map[string]any{"stdout": "", "exitCode": 2}},
		{"is_error", "go test ./...", map[string]any{"stdout": "boom", "is_error": true}},
		{"interrupted", "go test ./...", map[string]any{"stdout": "", "interrupted": true}},
		{"contradictory status", "go test ./...", map[string]any{"exitCode": 0, "exit_code": 1}},
		{"contradictory output", "go test ./...", map[string]any{"exit_code": 0, "stdout": "FAIL\tpkg"}},
		{"pending output", "go test ./...", map[string]any{"stdout": "running tests"}},
		{"pending status", "go test ./...", map[string]any{"status": "running", "stdout": "ok pkg"}},
		{"interrupted status", "go test ./...", map[string]any{"status": "interrupted", "exit_code": 0}},
		{"mixed output", "go test ./...", "ok pkg\nfailed"},
		{"ambiguous output", "go test ./...", "0 passed"},
		{"interrupted with exit", "go test ./...", map[string]any{"exit_code": 0, "signal": "SIGINT"}},
		{"ambiguous text", "go test ./...", "Exit code: 0\nExit code: 1"},
		{"string exit code", "go test ./...", "Exit code: 1\nWall time: 2s\nOutput:\n--- FAIL: TestX"},
		{"FAIL marker", "go test ./...", map[string]any{"stdout": "--- FAIL: TestX (0.00s)\nFAIL\tpkg\t0.1s", "stderr": ""}},
		{"jest failed count", "npx jest", map[string]any{"stdout": "Tests: 2 failed, 10 passed", "stderr": ""}},
		{"absent response", "go test ./...", nil},
		{"empty response object", "go test ./...", map[string]any{}},
		{"empty response string", "go test ./...", ""},
		{"only empty output fields", "go test ./...", map[string]any{"stdout": "", "stderr": "", "interrupted": false}},
		{"errexit and-list skipped then masked", "set -e; false && go test ./...; true", passingBash},
		{"gate then and-list then semicolon", "set -e; go test ./... && echo ok; true", passingBash},
		{"pipefail disabled again", "set -o pipefail; set +o pipefail; go test ./... | tee log", passingBash},
		{"errexit disabled again", "set -e; set +e; go test ./...; true", passingBash},
		{"subshell set -e leak", "set +e; (set -e); go test ./...; true", passingBash},
		{"subshell set -o pipefail leak", "(set -o pipefail); go test ./... | tee log", passingBash},
		{"subshell set +e ignores outer errexit", "set -e; (set +e; go test ./...; true)", passingBash},
		{"subshell gate not credited", "(go test ./...)", passingBash},
		{"masked by or-true", "go test ./... || true", passingBash},
		{"masked by trailing semicolon", "go test ./...; echo done", passingBash},
		{"masked by pipe", "go test ./... | tee /tmp/log", passingBash},
		{"backgrounded", "go test ./... &", passingBash},
		{"not a runner", "echo go test ./...", passingBash},
		{"go build only", "go build ./...", passingBash},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tmp := isolateTempDir(t)
			repo := newDirtyRepo(t)
			postEdit(t, "s-fail", repo, "app.go")
			postBash(t, "s-fail", repo, tc.cmd, tc.response)
			if r := readTestReceipt(t, tmp, "s-fail"); r.VerificationFresh {
				t.Fatalf("cmd=%q response=%v must not mark fresh: %+v", tc.cmd, tc.response, r)
			}
			if resp, raw := stopHook(t, "s-fail", repo, "Done."); resp.Decision != "block" {
				t.Fatalf("expected block, got %s", raw)
			}
		})
	}
}

func TestSessionReceiptRecognizesRunnersAndPassingShapes(t *testing.T) {
	cases := []struct {
		cmd      string
		response any
	}{
		{"go test ./...", map[string]any{"stdout": "ok", "exit_code": 0}},
		{"go vet ./...", map[string]any{"stdout": "", "exitCode": 0}},
		{"go test ./...", "Exit code: 0\nWall time: 1.2 seconds\nOutput:\nok  \tpkg\t0.2s"},
		{"cd web && pnpm test", passingBash},
		{"npm run test", passingBash},
		{"npm test -- --watch=false", passingBash},
		{"pnpm run test", passingBash},
		{"yarn test", passingBash},
		{"bun test", passingBash},
		{"npx jest --ci", passingBash},
		{"npx vitest run", passingBash},
		{"npx playwright test", passingBash},
		{"vitest run", passingBash},
		{"jest", passingBash},
		{"pytest -q", passingBash},
		{"uv run pytest", passingBash},
		{"poetry run pytest tests/", passingBash},
		{"cargo test", passingBash},
		{"cargo check", passingBash},
		{"./gradlew test", passingBash},
		{"gradlew check", passingBash},
		{"mvn test", passingBash},
		{"dotnet test", passingBash},
		{"mix test", passingBash},
		{"bundle exec rspec", passingBash},
		{"rspec spec/models", passingBash},
		{"rails test", passingBash},
		{"turbo test", passingBash},
		{"turbo run test", passingBash},
		{"just test", passingBash},
		{"bazel test //...", passingBash},
		{"make test", passingBash},
		{"scripts/validate.sh", passingBash},
		{"bash scripts/validate.sh", passingBash},
		{"node --test extras/x.test.mjs", passingBash},
		{"archlint .", passingBash},
		{"timeout 300 go test ./...", passingBash},
		{"set -euo pipefail; go test ./... | tee /tmp/log", passingBash},
	}
	for _, tc := range cases {
		t.Run(tc.cmd, func(t *testing.T) {
			tmp := isolateTempDir(t)
			repo := newDirtyRepo(t)
			postEdit(t, "s-run", repo, "app.go")
			postBash(t, "s-run", repo, tc.cmd, tc.response)
			if r := readTestReceipt(t, tmp, "s-run"); !r.VerificationFresh || r.LastGateCmd != tc.cmd {
				t.Fatalf("cmd=%q should mark fresh: %+v", tc.cmd, r)
			}
		})
	}
}

func TestSessionReceiptRecognizesBlueprintGates(t *testing.T) {
	tmp := isolateTempDir(t)
	repo := newDirtyRepo(t)
	blueprint := `{"gates":{"lint":["go","run","./scripts/cmd/maintainer","validate"],"e2e":"./ci/e2e.sh --fast"}}`
	if err := os.WriteFile(filepath.Join(repo, "blueprint.json"), []byte(blueprint), 0o600); err != nil {
		t.Fatal(err)
	}
	postEdit(t, "s-bp", repo, "app.go")
	postBash(t, "s-bp", repo, "go run ./scripts/cmd/other", passingBash)
	if r := readTestReceipt(t, tmp, "s-bp"); r.VerificationFresh {
		t.Fatalf("non-gate go run must not mark fresh: %+v", r)
	}
	postBash(t, "s-bp", repo, "go run ./scripts/cmd/maintainer validate", passingBash)
	if r := readTestReceipt(t, tmp, "s-bp"); !r.VerificationFresh {
		t.Fatalf("blueprint array gate must mark fresh: %+v", r)
	}
	postEdit(t, "s-bp", repo, "app.go")
	postBash(t, "s-bp", repo, "./ci/e2e.sh --fast", passingBash)
	if r := readTestReceipt(t, tmp, "s-bp"); !r.VerificationFresh {
		t.Fatalf("blueprint string gate must mark fresh: %+v", r)
	}
}

func TestSessionReceiptExtractsApplyPatchPathsAndCodeFilesOnly(t *testing.T) {
	tmp := isolateTempDir(t)
	repo := newDirtyRepo(t)
	runHook(t, []string{"--mode", "post-tool-use"}, map[string]any{
		"hook_event_name": "PostToolUse",
		"session_id":      "s-patch",
		"cwd":             repo,
		"tool_name":       "apply_patch",
		"tool_input": map[string]any{
			"patchText": "*** Begin Patch\n*** Update File: pkg/a.go\n@@\n-x\n+y\n*** Add File: docs/notes.md\n+hi\n*** Update File: web/old.ts\n*** Move to: web/new.ts\n@@\n-a\n+b\n*** End Patch",
		},
	})
	r := readTestReceipt(t, tmp, "s-patch")
	got := strings.Join(r.ModifiedCodeFiles, ",")
	for _, want := range []string{"pkg/a.go", "web/old.ts", "web/new.ts"} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %s in %v", want, r.ModifiedCodeFiles)
		}
	}
	if strings.Contains(got, "notes.md") {
		t.Fatalf("non-code file recorded: %v", r.ModifiedCodeFiles)
	}
	runHook(t, []string{"--mode", "post-tool-use"}, map[string]any{
		"hook_event_name": "PostToolUse",
		"session_id":      "s-patch",
		"cwd":             repo,
		"tool_name":       "Write",
		"tool_input":      map[string]any{"path": "cmd/main.py", "content": "print(1)\n"},
	})
	if r := readTestReceipt(t, tmp, "s-patch"); !strings.Contains(strings.Join(r.ModifiedCodeFiles, ","), "cmd/main.py") {
		t.Fatalf("Write path key not recorded: %v", r.ModifiedCodeFiles)
	}
}

func TestSessionReceiptFileIsPrivateAndSanitized(t *testing.T) {
	tmp := isolateTempDir(t)
	repo := newDirtyRepo(t)
	startSession(t, "../../evil/../id", repo)
	postEdit(t, "../../evil/../id", repo, "app.go")
	dirInfo, err := os.Lstat(testReceiptDir(tmp))
	if err != nil || !dirInfo.IsDir() || dirInfo.Mode().Perm() != 0o700 {
		t.Fatalf("receipt directory must be a private 0700 directory: %v %v", err, dirInfo)
	}
	entries, err := os.ReadDir(testReceiptDir(tmp))
	if err != nil {
		t.Fatal(err)
	}
	var found []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "megapowers-enforce-session-") {
			found = append(found, e.Name())
			info, err := e.Info()
			if err != nil {
				t.Fatal(err)
			}
			if info.Mode().Perm() != 0o600 || !info.Mode().IsRegular() {
				t.Fatalf("receipt %s mode %v, want regular 0600", e.Name(), info.Mode())
			}
			if strings.Contains(e.Name(), "/") || strings.Contains(e.Name(), "..") {
				t.Fatalf("unsanitized receipt name %q", e.Name())
			}
		}
		if strings.Contains(e.Name(), ".tmp") {
			t.Fatalf("leftover temp file %q", e.Name())
		}
	}
	if len(found) != 1 {
		t.Fatalf("expected exactly one receipt in TMPDIR, got %v", found)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(tmp), "evil")); err == nil {
		t.Fatal("receipt escaped TMPDIR")
	}
	if resp, raw := stopHook(t, "../../evil/../id", repo, "Done."); resp.Decision != "block" || !strings.Contains(resp.Reason, "app.go") {
		t.Fatalf("sanitized session lookup must find receipt, got %s", raw)
	}
	if resp, raw := stopHook(t, "evil_id", repo, "Done."); !strings.Contains(resp.Reason, "legacy.go") {
		t.Fatalf("distinct id must not collide with sanitized id, got %s", raw)
	}
}

func TestStopFallbackRecognizesModernRunnerReceipts(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	for _, msg := range []string{
		"Done. Ran `pnpm test`: passed.",
		"Done. Ran `uv run pytest`: passed.",
		"Done. Ran `poetry run pytest -q`: passed.",
		"Done. Ran `bundle exec rspec`: passed.",
		"Done. Ran `./gradlew test`: passed.",
		"Done. Ran `mvn test`: passed.",
		"Done. Ran `dotnet test`: passed.",
		"Done. Ran `mix test`: passed.",
		"Done. Ran `bun test`: passed.",
		"Done. Ran `yarn test`: passed.",
		"Done. Ran `turbo run test`: passed.",
		"Done. Ran `just test`: passed.",
		"Done. Ran `bazel test //...`: passed.",
		"Done. Ran `npx jest`: passed.",
		"Done. Ran `npx playwright test`: passed.",
		"Done. Ran `cargo check`: passed.",
		"Done. Ran `go vet ./...`: passed.",
		"Done. Ran `archlint .`: passed.",
		"Done. Ran `scripts/validate.sh`: passed.",
		"Done. Ran `rails test`: passed.",
	} {
		if resp, raw := stopHook(t, "", repo, msg); resp.Decision == "block" {
			t.Fatalf("fallback should accept %q, got %s", msg, raw)
		}
	}
	for _, msg := range []string{
		"Fixed. Please run `pnpm test` to confirm it passed.",
		"Done. pnpm test might pass.",
	} {
		if resp, raw := stopHook(t, "", repo, msg); resp.Decision != "block" {
			t.Fatalf("fallback should still block %q, got %s", msg, raw)
		}
	}
}

func TestSessionReceiptDetectsShellWrittenCodeFiles(t *testing.T) {
	tmp := isolateTempDir(t)
	repo := newDirtyRepo(t)
	// A pre-execution hook captures the session baseline: legacy.go is pre-existing dirt.
	runHook(t, []string{"--mode", "session-start"}, map[string]any{"hook_event_name": "SessionStart", "session_id": "s-shell", "cwd": repo})
	postBash(t, "s-shell", repo, "ls -la", passingBash)
	if err := os.WriteFile(filepath.Join(repo, "foo.go"), []byte("package app\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	postBash(t, "s-shell", repo, `echo "package app" > foo.go`, passingBash)
	r := readTestReceipt(t, tmp, "s-shell")
	if strings.Join(r.ModifiedCodeFiles, ",") != "foo.go" || r.VerificationFresh {
		t.Fatalf("shell-written foo.go must be recorded as an unverified session edit: %+v", r)
	}
	resp, raw := stopHook(t, "s-shell", repo, "Done.")
	if resp.Decision != "block" || !strings.Contains(resp.Reason, "foo.go") || strings.Contains(resp.Reason, "legacy.go") {
		t.Fatalf("expected block naming only foo.go, got %s", raw)
	}
	postBash(t, "s-shell", repo, "go test ./...", passingBash)
	if resp, raw := stopHook(t, "s-shell", repo, "Done."); resp.Decision == "block" {
		t.Fatalf("gate after shell edit must allow stop, got %s", raw)
	}
	// A change with no later hook call is still found at Stop, including a
	// change to the pre-existing dirty file.
	if err := os.WriteFile(filepath.Join(repo, "legacy.go"), []byte("package app // changed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	resp, raw = stopHook(t, "s-shell", repo, "Done.")
	if resp.Decision != "block" || !strings.Contains(resp.Reason, "legacy.go") {
		t.Fatalf("stop must detect the changed baseline file, got %s", raw)
	}
}

func TestSessionStartCapturesBaseline(t *testing.T) {
	tmp := isolateTempDir(t)
	repo := newDirtyRepo(t)
	runHook(t, []string{"--mode", "session-start"}, map[string]any{"hook_event_name": "SessionStart", "session_id": "s-start", "cwd": repo})
	data, err := os.ReadFile(filepath.Join(testReceiptDir(tmp), "megapowers-enforce-session-s-start.json"))
	if err != nil || !strings.Contains(string(data), `"baseline_captured": true`) || !strings.Contains(string(data), "legacy.go") {
		t.Fatalf("session-start must capture the baseline: %v %s", err, data)
	}
	if resp, raw := stopHook(t, "s-start", repo, "Done."); resp.Decision == "block" {
		t.Fatalf("untouched pre-existing dirt must not block, got %s", raw)
	}
	if err := os.WriteFile(filepath.Join(repo, "new.go"), []byte("package app\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if resp, raw := stopHook(t, "s-start", repo, "Done."); resp.Decision != "block" || !strings.Contains(resp.Reason, "new.go") {
		t.Fatalf("file written without any edit hook must block, got %s", raw)
	}
}

func TestSessionReceiptWithoutBaselineFallsBackToGitState(t *testing.T) {
	tmp := isolateTempDir(t)
	repo := newDirtyRepo(t)
	notRepo := t.TempDir()
	postBash(t, "s-nobase", notRepo, "ls -la", passingBash)
	data, err := os.ReadFile(filepath.Join(testReceiptDir(tmp), "megapowers-enforce-session-s-nobase.json"))
	if err != nil || !strings.Contains(string(data), `"baseline_captured": false`) {
		t.Fatalf("baseline outside a repo must be marked not captured: %v %s", err, data)
	}
	if resp, raw := stopHook(t, "s-nobase", repo, "Done."); resp.Decision != "block" || !strings.Contains(resp.Reason, "legacy.go") {
		t.Fatalf("unknown repo state must not count as zero edits, got %s", raw)
	}
}

func TestReceiptConcurrentUpdatesLoseNothing(t *testing.T) {
	tmp := isolateTempDir(t)
	const n = 16
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		go func(i int) {
			errs <- recordPostToolUse(hookInput{
				SessionID: "s-race",
				ToolName:  "Edit",
				ToolInput: map[string]any{"file_path": fmt.Sprintf("f%02d.go", i), "new_string": "x"},
			}, time.Now().UTC())
		}(i)
	}
	for i := 0; i < n; i++ {
		if err := <-errs; err != nil {
			t.Fatalf("concurrent update failed: %v", err)
		}
	}
	if r := readTestReceipt(t, tmp, "s-race"); len(r.ModifiedCodeFiles) != n {
		t.Fatalf("lost updates: got %d files %v, want %d", len(r.ModifiedCodeFiles), r.ModifiedCodeFiles, n)
	}
}

func TestStopRejectsForeignOrUnsafeReceipts(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix receipt permissions")
	}
	makeValidReceipt := func(t *testing.T, id, repo string) []byte {
		t.Helper()
		r := newSessionReceipt(id, repo)
		if !r.BaselineCaptured {
			t.Fatalf("failed to capture baseline for %s", repo)
		}
		r.VerificationFresh = true
		r.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		data, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	t.Run("untampered control receipt is accepted", func(t *testing.T) {
		tmp := isolateTempDir(t)
		repo := newDirtyRepo(t)
		dir := testReceiptDir(tmp)
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "megapowers-enforce-session-s-trust.json")
		if err := os.WriteFile(path, makeValidReceipt(t, "s-trust", repo), 0o600); err != nil {
			t.Fatal(err)
		}
		if resp, raw := stopHook(t, "s-trust", repo, "Done."); resp.Decision != "" {
			t.Fatalf("untampered control receipt must be accepted, got %s", raw)
		}
	})
	cases := []struct {
		name  string
		setup func(t *testing.T, repo, dir, path string)
	}{
		{"wrong session id", func(t *testing.T, repo, dir, path string) {
			if err := os.WriteFile(path, makeValidReceipt(t, "someone-else", repo), 0o600); err != nil {
				t.Fatal(err)
			}
		}},
		{"symlinked receipt", func(t *testing.T, repo, dir, path string) {
			target := filepath.Join(t.TempDir(), "target.json")
			if err := os.WriteFile(target, makeValidReceipt(t, "s-trust", repo), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, path); err != nil {
				t.Fatal(err)
			}
		}},
		{"group-readable receipt", func(t *testing.T, repo, dir, path string) {
			if err := os.WriteFile(path, makeValidReceipt(t, "s-trust", repo), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(path, 0o644); err != nil {
				t.Fatal(err)
			}
		}},
		{"shared receipt directory", func(t *testing.T, repo, dir, path string) {
			if err := os.WriteFile(path, makeValidReceipt(t, "s-trust", repo), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(dir, 0o777); err != nil {
				t.Fatal(err)
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tmp := isolateTempDir(t)
			repo := newDirtyRepo(t)
			dir := testReceiptDir(tmp)
			if err := os.Mkdir(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			tc.setup(t, repo, dir, filepath.Join(dir, "megapowers-enforce-session-s-trust.json"))
			if resp, raw := stopHook(t, "s-trust", repo, "Done."); resp.Decision != "block" || !strings.Contains(resp.Reason, "legacy.go") {
				t.Fatalf("untrusted receipt must fall back to the git check, got %s", raw)
			}
		})
	}
	t.Run("symlinked receipt directory", func(t *testing.T) {
		tmp := isolateTempDir(t)
		repo := newDirtyRepo(t)
		real := t.TempDir()
		if err := os.WriteFile(filepath.Join(real, "megapowers-enforce-session-s-trust.json"), makeValidReceipt(t, "s-trust", repo), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(real, testReceiptDir(tmp)); err != nil {
			t.Fatal(err)
		}
		if resp, raw := stopHook(t, "s-trust", repo, "Done."); resp.Decision != "block" || !strings.Contains(resp.Reason, "legacy.go") {
			t.Fatalf("symlinked receipt directory must not be trusted, got %s", raw)
		}
	})
}

func TestStopDoesNotTrustFreshReceiptWhileLocked(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	runHook(t, []string{"--mode", "session-start"}, map[string]any{"session_id": "s-lock", "cwd": repo})
	// Control: unlocked fresh receipt allows stop in dirty repo.
	if resp, raw := stopHook(t, "s-lock", repo, "Done."); resp.Decision != "" {
		t.Fatalf("unlocked control receipt must allow stop, got %s", raw)
	}
	path, ok := receiptPath("s-lock")
	if !ok {
		t.Fatal("missing receipt path")
	}
	locked := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- withReceiptLock(path, func() error {
			close(locked)
			<-release
			return nil
		})
	}()
	<-locked
	t.Cleanup(func() {
		close(release)
		if err := <-done; err != nil {
			t.Errorf("holder lock error: %v", err)
		}
	})

	prevTimeout := receiptStopLockTimeout
	receiptStopLockTimeout = 150 * time.Millisecond
	t.Cleanup(func() { receiptStopLockTimeout = prevTimeout })

	if resp, raw := stopHook(t, "s-lock", repo, "Done."); resp.Decision != "block" || !strings.Contains(resp.Reason, "legacy.go") {
		t.Fatalf("Stop must not trust a fresh receipt while lock is held; expected fallback block, got %s", raw)
	}
}

func TestPreToolUseCapturesBaselineBeforeFirstBashWrite(t *testing.T) {
	tmp := isolateTempDir(t)
	repo := newDirtyRepo(t)
	// No SessionStart hook ran; pre-tool-use runs before the first Bash tool executes.
	prePayload, _ := json.Marshal(hookInput{
		SessionID: "s-pre",
		CWD:       repo,
		ToolName:  "Bash",
		ToolInput: map[string]any{"command": "echo 'package p' > foo.go && go test ./..."},
	})
	var stdout, stderr bytes.Buffer
	if code := run([]string{"--mode", "pre-tool-use"}, bytes.NewReader(prePayload), &stdout, &stderr); code != 0 {
		t.Fatalf("pre-tool-use exit=%d stderr=%s", code, stderr.String())
	}
	// Tool executes: creates foo.go and runs go test.
	if err := os.WriteFile(filepath.Join(repo, "foo.go"), []byte("package p\nfunc Foo() {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	postBash(t, "s-pre", repo, "echo 'package p' > foo.go && go test ./...", passingBash)
	r := readTestReceipt(t, tmp, "s-pre")
	if _, ok := r.BaselineDirtyFiles["foo.go"]; ok {
		t.Fatalf("foo.go must NOT be captured as pre-existing dirt in baseline: %+v", r.BaselineDirtyFiles)
	}
	if r.VerificationFresh {
		t.Fatalf("first bash call that writes foo.go and runs go test must NOT mark fresh: %+v", r)
	}
	if resp, raw := stopHook(t, "s-pre", repo, "Done."); resp.Decision != "block" || !strings.Contains(resp.Reason, "foo.go") {
		t.Fatalf("expected stop to block naming foo.go, got %s", raw)
	}
}

func TestDiffDirtyDetectsRevertedOrDeletedFileAfterGate(t *testing.T) {
	isolateTempDir(t)
	repo := newDirtyRepo(t)
	runHook(t, []string{"--mode", "session-start"}, map[string]any{"session_id": "s-revert", "cwd": repo})
	// Create a new code file and verify it with a passing gate.
	foo := filepath.Join(repo, "foo.go")
	if err := os.WriteFile(foo, []byte("package app\nfunc Foo() {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	postBash(t, "s-revert", repo, "echo write", passingBash)
	postBash(t, "s-revert", repo, "go test ./...", passingBash)
	if resp, raw := stopHook(t, "s-revert", repo, "Done."); resp.Decision != "" {
		t.Fatalf("expected allow after clean gate, got %s", raw)
	}
	// Now remove/revert foo.go after the gate: bidirectional diff must detect the change.
	if err := os.Remove(foo); err != nil {
		t.Fatal(err)
	}
	if resp, raw := stopHook(t, "s-revert", repo, "Done."); resp.Decision != "block" || !strings.Contains(resp.Reason, "foo.go") {
		t.Fatalf("reverted/deleted file after gate must invalidate freshness and block, got %s", raw)
	}
}

func TestClaudeHooksConfigIncludesSessionStart(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "extras", "enforcement", "claude", "hooks.json"))
	if err != nil {
		t.Fatalf("read claude/hooks.json: %v", err)
	}
	var cfg struct {
		Hooks map[string][]struct {
			Matcher string `json:"matcher"`
			Hooks   []struct {
				Type    string `json:"type"`
				Command string `json:"command"`
				Timeout int    `json:"timeout"`
			} `json:"hooks"`
		} `json:"hooks"`
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		t.Fatalf("parse claude/hooks.json: %v", err)
	}
	entries := cfg.Hooks["SessionStart"]
	failures := cfg.Hooks["PostToolUseFailure"]
	if len(failures) != 1 || failures[0].Matcher != "Bash" || len(failures[0].Hooks) != 1 || failures[0].Hooks[0].Command != "megapowers-enforce --mode post-tool-use --ask" {
		t.Fatalf("unexpected failure hook: %+v", failures)
	}
	if len(entries) == 0 || len(entries[0].Hooks) == 0 {
		t.Fatalf("claude/hooks.json must define SessionStart hook")
	}
	h := entries[0].Hooks[0]
	if h.Command != "megapowers-enforce --mode session-start" || h.Timeout != 5 {
		t.Fatalf("unexpected SessionStart hook: %+v", h)
	}
}

func TestPreToolUseNonGitThenGitInitDoesNotTrustPostToolBaseline(t *testing.T) {
	tmp := isolateTempDir(t)
	dir := t.TempDir()
	// PreToolUse runs in a non-git directory: baseline cannot be captured.
	runHook(t, []string{"--mode", "pre-tool-use"}, map[string]any{
		"session_id": "s-gitinit",
		"cwd":        dir,
		"tool_name":  "Bash",
		"tool_input": map[string]any{"command": "git init && echo 'package main' > main.go"},
	})
	// Simulate the Bash tool creating a git repo and writing main.go.
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	git("init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte("package main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// PostToolUse must NOT capture post-tool dirt as pre-existing baseline.
	postBash(t, "s-gitinit", dir, "git init && echo 'package main' > main.go", passingBash)
	r := readTestReceipt(t, tmp, "s-gitinit")
	if r.BaselineCaptured {
		t.Fatalf("post-tool-use must not capture post-tool repo dirt as baseline: %+v", r)
	}
	if resp, raw := stopHook(t, "s-gitinit", dir, "Done."); resp.Decision != "block" || !strings.Contains(resp.Reason, "main.go") {
		t.Fatalf("Stop must fall back to git status and block on main.go, got %s", raw)
	}
}
