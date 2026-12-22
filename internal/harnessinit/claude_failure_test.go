package harnessinit

import (
	"bytes"
	"encoding/json"
	"os/exec"
	"strings"
	"testing"

	"github.com/lawzava/megapowers/internal/enforce"
)

func TestClaudeGeneratedFailureHook(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	repo := t.TempDir()
	if err := exec.Command("git", "-C", repo, "init", "-q").Run(); err != nil {
		t.Fatal(err)
	}
	_, _, plan := hookPlan("claude")
	events := map[string]any{}
	installHooks(events, plan, "claude", "megapowers", "ask")
	run := func(event, tool string, payload map[string]any) string {
		t.Helper()
		payload["session_id"], payload["cwd"], payload["hook_event_name"], payload["tool_name"] = "generated", repo, event, tool
		data, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		groups, _ := events[event].([]any)
		for _, group := range groups {
			g := group.(map[string]any)
			matcher, _ := g["matcher"].(string)
			if event == "PostToolUseFailure" && matcher != "Bash" {
				t.Fatalf("unexpected failure matcher: %q", matcher)
			}
			if matcher != "" && !strings.Contains(matcher, tool) {
				continue
			}
			cmd := g["hooks"].([]any)[0].(map[string]any)["command"].(string)
			var out, stderr bytes.Buffer
			if enforce.Run(strings.Fields(cmd)[2:], bytes.NewReader(data), &out, &stderr) != 0 || stderr.Len() != 0 {
				t.Fatalf("%s: %s", cmd, stderr.String())
			}
			return strings.TrimSpace(out.String())
		}
		t.Fatalf("missing %s %s", event, tool)
		return ""
	}
	run("SessionStart", "", map[string]any{})
	run("PostToolUse", "Write", map[string]any{"tool_input": map[string]string{"file_path": "a.go"}})
	tool := map[string]string{"command": "go test ./..."}
	stop := func(active bool) string {
		return run("Stop", "", map[string]any{"last_assistant_message": "Done.", "stop_hook_active": active})
	}
	run("PostToolUse", "Bash", map[string]any{"tool_input": tool, "tool_response": map[string]any{"stdout": "ok\tpkg", "interrupted": false}})
	if got := stop(false); got != "{}" {
		t.Fatalf("after pass: %s", got)
	}
	run("PostToolUseFailure", "Bash", map[string]any{"tool_input": tool, "error": "Exit code 1", "is_interrupt": false})
	if got := stop(false); !strings.Contains(got, "additionalContext") || strings.Contains(got, `"decision":"block"`) {
		t.Fatalf("expected advisory after failure: %s", got)
	}
	if got := stop(true); got != "{}" {
		t.Fatalf("stop loop: %s", got)
	}
}
