package enforce

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestPreToolUseBlocksExternalAndDestructiveCommands(t *testing.T) {
	cases := []struct {
		name  string
		cmd   string
		block bool
	}{
		{"force push", "git push --force origin main", true},
		{"short force push", "git push -f origin feature", true},
		{"normal push", "git push origin main", true},
		{"sh -c wrapper", `sh -c "git push --force origin main"`, true},
		{"bash -lc wrapper", `bash -lc 'gh pr merge 42'`, true},
		{"timeout wrapper", "timeout 30 git push origin main", true},
		{"timeout with kill-after flag", "timeout -k 2s 10s git push origin main", true},
		{"env unset wrapper", "env -u FOO git push origin main", true},
		{"env split-string wrapper", `env -S "git push --force origin main"`, true},
		{"env attached split-string wrapper", `env -S"git push --force origin main"`, true},
		{"env long split-string wrapper", `env --split-string="gh pr merge 42"`, true},
		{"nohup wrapper", "nohup npm publish --access public", true},
		{"hard reset", "git reset --hard HEAD~1", true},
		{"no verify commit", "git commit --no-verify -m fix", true},
		{"no gpg sign commit", "git commit --no-gpg-sign -m fix", true},
		{"gh pr merge", "gh pr merge 42 --squash", true},
		{"npm publish", "npm publish --access public", true},
		{"kubectl apply", "kubectl apply -f deploy.yaml", true},
		{"external curl POST", "curl -X POST https://api.example.com/v1/deploy -d '{}'", true},
		{"rm rf root", "rm -rf /", true},
		{"local go test", "go test ./...", false},
		{"git status", "git status --short", false},
		{"local curl GET", "curl https://api.example.com/status", false},
		{"localhost curl POST", "curl -X POST http://127.0.0.1:8080/test -d '{}'", false},
		{"quoted echo string", `echo "git push --force"`, false},
		{"grep pattern", `grep -n "npm publish" README.md`, false},
		{"heredoc body containing push", "cat <<'EOF'\ngit push --force origin main\nEOF\n", false},
		{"push after heredoc", "cat <<'EOF'\nhello\nEOF\ngit push origin main\n", true},
		{"push after bash here-string", "read -r value <<< \"hello\"\ngit push origin main\n", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			payload, _ := json.Marshal(map[string]any{
				"hook_event_name": "PreToolUse",
				"tool_name":       "Bash",
				"tool_input":      map[string]any{"command": tc.cmd},
			})
			var stdout, stderr bytes.Buffer
			code := run([]string{"--mode", "pre-tool-use"}, bytes.NewReader(payload), &stdout, &stderr)
			if code != 0 {
				t.Fatalf("unexpected non-zero hook exit %d: %s", code, stderr.String())
			}
			var resp hookResponse
			if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
				t.Fatalf("invalid JSON response %q: %v", stdout.String(), err)
			}
			blocked := resp.Decision == "block" || (resp.HookSpecificOutput != nil && resp.HookSpecificOutput.PermissionDecision == "deny")
			if blocked != tc.block {
				t.Fatalf("cmd=%q blocked=%t, want %t (response=%s)", tc.cmd, blocked, tc.block, stdout.String())
			}
		})
	}
}

func TestPreToolUseRespectsSessionAllowEnv(t *testing.T) {
	t.Setenv("MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL", "1")
	payload := []byte(`{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git push origin main"}}`)
	var stdout, stderr bytes.Buffer
	if code := run([]string{"--mode", "pre-tool-use"}, bytes.NewReader(payload), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), `"deny"`) || strings.Contains(stdout.String(), `"block"`) {
		t.Fatalf("expected allow when MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL=1, got %s", stdout.String())
	}
}

func TestEditBarGuardCatchesSingleAndMultiEditPreWriteAndHonorsWaiver(t *testing.T) {
	badPayload, _ := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse",
		"tool_name":       "Edit",
		"tool_input": map[string]any{
			"file_path":  "pkg/auth/auth_test.go",
			"new_string": "func TestAuth(t *testing.T) {\n\tt.Skip(\"flaky\")\n}\n",
		},
	})
	var stdout, stderr bytes.Buffer
	if code := run([]string{"--mode", "bar-guard"}, bytes.NewReader(badPayload), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	var resp hookResponse
	if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if resp.Decision != "block" || resp.HookSpecificOutput == nil || resp.HookSpecificOutput.PermissionDecision != "deny" || !strings.Contains(resp.Reason, "skipped") {
		t.Fatalf("expected pre-write deny for t.Skip, got %s", stdout.String())
	}

	multiEditPayload, _ := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse",
		"tool_name":       "MultiEdit",
		"tool_input": map[string]any{
			"file_path": "pkg/auth/auth_test.go",
			"edits": []map[string]any{
				{"old_string": "a", "new_string": "b"},
				{"old_string": "c", "new_string": "t.Skip(\"later\")"},
			},
		},
	})
	stdout.Reset()
	if code := run([]string{"--mode", "bar-guard"}, bytes.NewReader(multiEditPayload), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"deny"`) {
		t.Fatalf("expected MultiEdit edits[] bar-guard deny, got %s", stdout.String())
	}

	waivedPayload, _ := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse",
		"tool_name":       "Edit",
		"tool_input": map[string]any{
			"file_path":  "pkg/auth/auth_test.go",
			"new_string": "func TestAuth(t *testing.T) {\n\tt.Skip(\"platform only\") // bar-guard:allow linux only\n}\n",
		},
	})
	stdout.Reset()
	if code := run([]string{"--mode", "bar-guard"}, bytes.NewReader(waivedPayload), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), `"block"`) || strings.Contains(stdout.String(), `"deny"`) {
		t.Fatalf("expected waiver to allow edit, got %s", stdout.String())
	}

	removeSkipPatch, _ := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse",
		"tool_name":       "apply_patch",
		"tool_input": map[string]any{
			"file_path": "pkg/auth/auth_test.go",
			"patchText": "*** Begin Patch\n*** Update File: pkg/auth/auth_test.go\n@@ -1,2 +1,2 @@\n-\tt.Skip(\"old\")\n+\tcheck(t)\n*** End Patch",
		},
	})
	stdout.Reset()
	if code := run([]string{"--mode", "bar-guard"}, bytes.NewReader(removeSkipPatch), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), `"block"`) || strings.Contains(stdout.String(), `"deny"`) {
		t.Fatalf("expected removing t.Skip in patchText to pass, got %s", stdout.String())
	}

	plusThreePatch, _ := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse",
		"tool_name":       "apply_patch",
		"tool_input": map[string]any{
			"file_path": "pkg/a.js",
			"patchText": "--- a/pkg/a.js\n+++ b/pkg/a.js\n@@ -1,1 +1,1 @@\n--- count;\n+++ count; // eslint-disable-next-line\n",
		},
	})
	stdout.Reset()
	if code := run([]string{"--mode", "bar-guard"}, bytes.NewReader(plusThreePatch), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"deny"`) {
		t.Fatalf("expected added +++ line inside hunk to be inspected and denied, got %s", stdout.String())
	}

	pyContextPatch, _ := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse",
		"tool_name":       "apply_patch",
		"tool_input": map[string]any{
			"file_path": "pkg/a.py",
			"patchText": "--- a/pkg/a.py\n+++ b/pkg/a.py\n@@ -1,2 +1,4 @@\n+except ValueError:\n+    pass\n     # bar-guard:allow context note\n     recover()\n",
		},
	})
	stdout.Reset()
	if code := run([]string{"--mode", "bar-guard"}, bytes.NewReader(pyContextPatch), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), `"deny"`) || strings.Contains(stdout.String(), `"block"`) {
		t.Fatalf("expected patch adding pass above unchanged indented recover() to pass, got %s", stdout.String())
	}

	multilineEmptyErr, _ := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse",
		"tool_name":       "Edit",
		"tool_input": map[string]any{
			"file_path":  "pkg/a.go",
			"new_string": "if err != nil {\n}\n",
		},
	})
	stdout.Reset()
	if code := run([]string{"--mode", "bar-guard"}, bytes.NewReader(multilineEmptyErr), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"deny"`) {
		t.Fatalf("expected multiline empty error handler to be denied, got %s", stdout.String())
	}

	nonEmptyPyExcept, _ := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse",
		"tool_name":       "Edit",
		"tool_input": map[string]any{
			"file_path":  "pkg/a.py",
			"new_string": "except ValueError:\n    pass\n    recover()\n",
		},
	})
	stdout.Reset()
	if code := run([]string{"--mode", "bar-guard"}, bytes.NewReader(nonEmptyPyExcept), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), `"deny"`) || strings.Contains(stdout.String(), `"block"`) {
		t.Fatalf("expected non-empty Python except suite to pass, got %s", stdout.String())
	}
}

func TestStopGateRequiresFreshEvidenceAndCatchesUntrackedSubdirs(t *testing.T) {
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
	if err := os.WriteFile(filepath.Join(repo, "app.go"), []byte("package app\n\nfunc OK() bool { return true }\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	git("add", "app.go")
	git("-c", "commit.gpgsign=false", "commit", "-qm", "init")

	// Create a new .go file inside an untracked subdirectory (default git status hides it).
	if err := os.MkdirAll(filepath.Join(repo, "newpkg"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "newpkg", "helper.go"), []byte("package newpkg\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Mentioning a prior failure without running a fresh check must STILL block.
	priorFailClaim, _ := json.Marshal(map[string]any{
		"hook_event_name":        "Stop",
		"cwd":                    repo,
		"last_assistant_message": "The earlier test failed; I fixed it and added newpkg/helper.go.",
		"stop_hook_active":       false,
	})
	var stdout, stderr bytes.Buffer
	if code := run([]string{"--mode", "stop"}, bytes.NewReader(priorFailClaim), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	var resp hookResponse
	if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Decision != "block" || !strings.Contains(resp.Reason, "newpkg/helper.go") {
		t.Fatalf("expected stop gate to catch untracked subdir + reject bare 'failed', got %s", stdout.String())
	}

	// Telling the user to run/rerun/check go test must STILL block even when 'passed' appears.
	for _, msg := range []string{
		"Fixed; run `go test ./...` to verify. The build passed yesterday.",
		"Fixed. Please rerun go test and confirm it passed.",
		"Fixed. Check whether go test passed.",
		"Fixed. Find out if go test passed.",
		"Fixed. go test might not have passed.",
		"Fixed. go test ./...||echo passed.",
		"Fixed. Ran `go test ./different`: passed.",
	} {
		unrunCmdClaim, _ := json.Marshal(map[string]any{
			"hook_event_name":        "Stop",
			"cwd":                    repo,
			"last_assistant_message": msg,
			"stop_hook_active":       false,
		})
		stdout.Reset()
		if code := run([]string{"--mode", "stop"}, bytes.NewReader(unrunCmdClaim), &stdout, &stderr); code != 0 {
			t.Fatalf("exit=%d stderr=%s", code, stderr.String())
		}
		if !strings.Contains(stdout.String(), `"block"`) {
			t.Fatalf("expected stop gate to block %q, got %s", msg, stdout.String())
		}
	}

	// Concrete verification command -> allow.
	verified, _ := json.Marshal(map[string]any{
		"hook_event_name":        "Stop",
		"cwd":                    repo,
		"last_assistant_message": "Added newpkg/helper.go and ran `go test ./...` (exit 0).",
		"stop_hook_active":       false,
	})
	stdout.Reset()
	if code := run([]string{"--mode", "stop"}, bytes.NewReader(verified), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), `"block"`) {
		t.Fatalf("expected verified completion to pass stop gate, got %s", stdout.String())
	}

	// Explicit NOT VERIFIED gap -> allow.
	explicitGap, _ := json.Marshal(map[string]any{
		"hook_event_name":        "Stop",
		"cwd":                    repo,
		"last_assistant_message": "NOT VERIFIED: added newpkg/helper.go, tests not run yet.",
		"stop_hook_active":       false,
	})
	stdout.Reset()
	if code := run([]string{"--mode", "stop"}, bytes.NewReader(explicitGap), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), `"block"`) {
		t.Fatalf("expected explicit NOT VERIFIED gap to pass stop gate, got %s", stdout.String())
	}

	// stop_hook_active == true -> always allow to prevent loops.
	loopGuard, _ := json.Marshal(map[string]any{
		"hook_event_name":        "Stop",
		"cwd":                    repo,
		"last_assistant_message": "Done!",
		"stop_hook_active":       true,
	})
	stdout.Reset()
	if code := run([]string{"--mode", "stop"}, bytes.NewReader(loopGuard), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), `"block"`) {
		t.Fatalf("stop_hook_active=true must not block again: %s", stdout.String())
	}
}

func TestPostCompactEmitsFactualThreeLineAnchor(t *testing.T) {
	payload := []byte(`{"hook_event_name":"PostCompact"}`)
	var stdout, stderr bytes.Buffer
	if code := run([]string{"--mode", "post-compact"}, bytes.NewReader(payload), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	var resp hookResponse
	if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.HookSpecificOutput == nil || !strings.Contains(resp.HookSpecificOutput.AdditionalContext, "Megapowers session boundaries") {
		t.Fatalf("missing factual A-anchor in response: %s", stdout.String())
	}
}

func TestAskModeEscalatesPreToolUseAndWarnsOnStopWithoutBlocking(t *testing.T) {
	shellPayload := []byte(`{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git push origin main"}}`)
	var stdout, stderr bytes.Buffer
	if code := run([]string{"--mode", "pre-tool-use", "--ask"}, bytes.NewReader(shellPayload), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	var shellResp hookResponse
	if err := json.Unmarshal(stdout.Bytes(), &shellResp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if shellResp.Decision != "" || shellResp.HookSpecificOutput == nil || shellResp.HookSpecificOutput.PermissionDecision != "ask" {
		t.Fatalf("expected PreToolUse permissionDecision=ask without block, got %s", stdout.String())
	}

	editPayload := []byte(`{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"a_test.go","new_string":"t.Skip(\"x\")"}}`)
	stdout.Reset()
	if code := run([]string{"--mode", "bar-guard", "--ask"}, bytes.NewReader(editPayload), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	var editResp hookResponse
	if err := json.Unmarshal(stdout.Bytes(), &editResp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if editResp.Decision != "" || editResp.HookSpecificOutput == nil || editResp.HookSpecificOutput.PermissionDecision != "ask" {
		t.Fatalf("expected bar-guard permissionDecision=ask without block, got %s", stdout.String())
	}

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
	if err := os.WriteFile(filepath.Join(repo, "app.go"), []byte("package app\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	stopPayload, _ := json.Marshal(map[string]any{
		"hook_event_name":        "Stop",
		"cwd":                    repo,
		"last_assistant_message": "All done!",
		"stop_hook_active":       false,
	})
	stdout.Reset()
	if code := run([]string{"--mode", "stop", "--ask"}, bytes.NewReader(stopPayload), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	var stopResp hookResponse
	if err := json.Unmarshal(stdout.Bytes(), &stopResp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if stopResp.Decision != "" || stopResp.HookSpecificOutput == nil || !strings.Contains(stopResp.HookSpecificOutput.AdditionalContext, "app.go") {
		t.Fatalf("expected stop --ask to emit advisory context without blocking, got %s", stdout.String())
	}

	// --advisory takes precedence over --ask.
	stdout.Reset()
	if code := run([]string{"--mode", "pre-tool-use", "--advisory", "--ask"}, bytes.NewReader(shellPayload), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	var precResp hookResponse
	if err := json.Unmarshal(stdout.Bytes(), &precResp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if precResp.Decision != "" || precResp.HookSpecificOutput == nil || precResp.HookSpecificOutput.PermissionDecision != "" || precResp.HookSpecificOutput.AdditionalContext == "" {
		t.Fatalf("expected --advisory to override --ask with advisory context only, got %s", stdout.String())
	}

	// post-edit-bar-guard is always PostToolUse diagnostic-only even with --ask and a PreToolUse event name.
	postEditPayload := []byte(`{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"a_test.go","new_string":"t.Skip(\"x\")"}}`)
	stdout.Reset()
	if code := run([]string{"--mode", "post-edit-bar-guard", "--ask"}, bytes.NewReader(postEditPayload), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	var postResp hookResponse
	if err := json.Unmarshal(stdout.Bytes(), &postResp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if postResp.Decision != "" || postResp.HookSpecificOutput == nil || postResp.HookSpecificOutput.HookEventName != "PostToolUse" || postResp.HookSpecificOutput.PermissionDecision != "" || postResp.HookSpecificOutput.AdditionalContext == "" {
		t.Fatalf("expected post-edit-bar-guard to stay PostToolUse diagnostic-only, got %s", stdout.String())
	}
	if strings.Contains(stdout.String(), `\u003c`) {
		t.Fatalf("expected unescaped <reason> in JSON output, got %s", stdout.String())
	}
}
