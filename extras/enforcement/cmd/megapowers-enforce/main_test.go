package main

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
