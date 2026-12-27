package enforce

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func runPreToolUseShell(t *testing.T, cmd string, extra ...string) (hookResponse, string) {
	t.Helper()
	payload, _ := json.Marshal(map[string]any{
		"hook_event_name": "PreToolUse",
		"tool_name":       "Bash",
		"tool_input":      map[string]any{"command": cmd},
	})
	var stdout, stderr bytes.Buffer
	args := append([]string{"--mode", "pre-tool-use"}, extra...)
	if code := run(args, bytes.NewReader(payload), &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%s", code, stderr.String())
	}
	var resp hookResponse
	if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON %q: %v", stdout.String(), err)
	}
	return resp, stdout.String()
}

func TestRunsInBackgroundReadsEachHarnessFlag(t *testing.T) {
	for _, key := range []string{"run_in_background", "background", "IsDaemon"} {
		if !runsInBackground(map[string]any{key: true}) {
			t.Errorf("%s: true not read as background", key)
		}
		for _, v := range []any{false, "true", 1.0, nil} {
			if runsInBackground(map[string]any{key: v}) {
				t.Errorf("%s: %v read as background", key, v)
			}
		}
	}
}

func isDenied(resp hookResponse) bool {
	return resp.Decision == "block" || (resp.HookSpecificOutput != nil && resp.HookSpecificOutput.PermissionDecision == "deny")
}

func TestPreToolUseBlocksHookAndSigningBypassEvenWithAllowExternal(t *testing.T) {
	t.Setenv("MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL", "1")
	cases := []struct {
		name  string
		cmd   string
		block bool
	}{
		{"commit --no-verify", "git commit --no-verify -m fix", true},
		{"commit --no-gpg-sign", "git commit --no-gpg-sign -m fix", true},
		{"commit short -n", "git commit -n -m fix", true},
		{"commit combined -anm", `git commit -anm "fix"`, true},
		{"push --no-verify", "git push --no-verify origin feature", true},
		{"merge --no-verify", "git merge --no-verify feature", true},
		{"rebase --no-gpg-sign", "git rebase --no-gpg-sign main", true},
		{"git -C commit --no-verify", "git -C /repo commit --no-verify -m x", true},
		{"HUSKY=0 prefix", "HUSKY=0 git commit -m fix", true},
		{"LEFTHOOK=0 prefix", "LEFTHOOK=0 git push origin feature", true},
		{"env HUSKY=0 prefix", "env HUSKY=0 git commit -m fix", true},
		{"export HUSKY=0", "export HUSKY=0 && git commit -m fix", true},
		{"nested sh -c", `sh -c "git commit --no-verify -m x"`, true},
		{"chained after test", "go test ./... && git commit --no-verify -m x", true},
		{"subshell group", "(git commit --no-verify -m x)", true},
		{"brace group", "{ git commit -n -m x; }", true},
		{"git status", "git status --short", false},
		{"echo quoted flag", `echo "--no-verify"`, false},
		{"grep for flag", `grep -rn -- "--no-verify" .`, false},
		{"log grep flag value", "git log --grep=--no-verify", false},
		{"commit message mentions flag", `git commit -m "docs: explain --no-verify policy"`, false},
		{"commit message value -n", "git commit -m -n", false},
		{"push dry-run -n", "git push -n origin feature", false},
		{"heredoc body", "cat <<'EOF'\ngit commit --no-verify -m x\nEOF\n", false},
		{"HUSKY=1 is fine", "HUSKY=1 git commit -m fix", false},
		{"plain signed commit", "git commit -S -m fix", false},
		{"approved push", "git push origin feature", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp, raw := runPreToolUseShell(t, tc.cmd)
			if isDenied(resp) != tc.block {
				t.Fatalf("cmd=%q denied=%t want %t: %s", tc.cmd, isDenied(resp), tc.block, raw)
			}
			if tc.block && !strings.Contains(resp.Reason, "bypass") {
				t.Fatalf("reason must name the hook/signing bypass rule: %s", raw)
			}
			if tc.block && !strings.Contains(resp.Reason, "MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL does not") {
				t.Fatalf("reason must say the allow-external switch does not apply: %s", raw)
			}
		})
	}
}

func TestPreToolUseForceBypassStillBlockedByDefault(t *testing.T) {
	for _, cmd := range []string{"git push --force origin main", "git push -f origin main", "git commit --no-verify -m x"} {
		resp, raw := runPreToolUseShell(t, cmd)
		if !isDenied(resp) {
			t.Fatalf("expected %q denied, got %s", cmd, raw)
		}
	}
}

func TestPreToolUseBlocksForegroundSleep(t *testing.T) {
	t.Setenv("MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL", "1")
	cases := []struct {
		name  string
		cmd   string
		block bool
	}{
		{"bare sleep", "sleep 6", true},
		{"sleep then chain", "sleep 30 && curl http://127.0.0.1:8080/health", true},
		{"sleep then semicolon", "sleep 10; echo done", true},
		{"sleep seconds suffix", "sleep 6s", true},
		{"sleep minutes suffix", "sleep 1m", true},
		{"sleep fractional over limit", "sleep 5.5", true},
		{"sleep fractional minutes", "sleep 0.1m", true},
		{"sleep operands add up", "sleep 3 3", true},
		{"short sleep at limit", "sleep 5", false},
		{"short sleep suffix", "sleep 5s", false},
		{"short sleep fractional", "sleep 0.5", false},
		{"short sleep then chain", "sleep 2 && curl http://127.0.0.1:8080/health", false},
		{"short sleep then long sleep", "sleep 1; sleep 60", true},
		{"sleep variable", "sleep $DELAY", true},
		{"after cd", "cd /tmp && sleep 20", true},
		{"timeout wrapper", "timeout 60 sleep 50", true},
		{"nested bash -c", `bash -c "sleep 50"`, true},
		{"redirect not background", "sleep 50 2>&1", true},
		{"subshell group", "(sleep 50)", true},
		{"brace group", "{ sleep 50; }", true},
		{"option terminator", "sleep -- 50", true},
		{"option terminator zero", "sleep -- 0", false},
		{"zero sleep", "sleep 0", false},
		{"zero seconds", "sleep 0s", false},
		{"backgrounded", "sleep 50 &", false},
		{"backgrounded then wait", "sleep 50 & echo started", false},
		{"backgrounded subshell", "(sleep 50; kill $PID) &", false},
		{"bounded poll loop", "for i in $(seq 1 30); do curl -sf http://127.0.0.1:8080/ && break; sleep 20; done", false},
		{"echo text", `echo "sleep 50"`, false},
		{"heredoc body", "cat <<'EOF'\nsleep 50\nEOF\n", false},
		{"no sleep", "go test ./... 2>&1 | tee /tmp/log", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp, raw := runPreToolUseShell(t, tc.cmd)
			if isDenied(resp) != tc.block {
				t.Fatalf("cmd=%q denied=%t want %t: %s", tc.cmd, isDenied(resp), tc.block, raw)
			}
			if tc.block && !strings.Contains(resp.Reason, "Use bounded event waits or background watchers instead of foreground sleep") {
				t.Fatalf("missing sleep guidance: %s", raw)
			}
		})
	}
}

func TestPreToolUseGuardsHonorAskAndAdvisory(t *testing.T) {
	// The agent can fix a long sleep itself, so --ask must not prompt the user.
	resp, raw := runPreToolUseShell(t, "sleep 60", "--ask")
	if !isDenied(resp) || resp.HookSpecificOutput == nil || resp.HookSpecificOutput.PermissionDecision != "deny" {
		t.Fatalf("expected deny for sleep in --ask mode, got %s", raw)
	}
	resp, raw = runPreToolUseShell(t, "sleep 60", "--ask", "--advisory")
	if isDenied(resp) || resp.HookSpecificOutput == nil || !strings.Contains(resp.HookSpecificOutput.AdditionalContext, "foreground sleep") {
		t.Fatalf("expected advisory context for sleep, got %s", raw)
	}
	for _, cmd := range []string{"git commit --no-verify -m x", "sleep 60 & git push --force origin main", "sleep 2; git push --force origin main", "sleep 2; (git push --force origin main)"} {
		resp, raw = runPreToolUseShell(t, cmd, "--ask")
		if isDenied(resp) || resp.HookSpecificOutput == nil || resp.HookSpecificOutput.PermissionDecision != "ask" {
			t.Fatalf("expected ask for %q in --ask mode, got %s", cmd, raw)
		}
	}
	resp, raw = runPreToolUseShell(t, "git commit --no-verify -m x", "--advisory")
	if resp.Decision != "" || resp.HookSpecificOutput == nil || resp.HookSpecificOutput.PermissionDecision != "" || !strings.Contains(resp.HookSpecificOutput.AdditionalContext, "bypass") {
		t.Fatalf("expected advisory context for bypass, got %s", raw)
	}
}
