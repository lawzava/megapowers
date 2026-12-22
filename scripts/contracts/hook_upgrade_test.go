package contracts

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Exercise the installed command, not the handler in isolation. No model or
// signed-in home is involved. These are host-shaped events, not live traffic.
func TestHookUpgrade(t *testing.T) {
	root, home, repo := repoRoot(t), t.TempDir(), t.TempDir()
	bin := filepath.Join(home, "source")
	if out, code := run(t, root, nil, "go", "build", "-o", bin, "./cmd/megapowers"); code != 0 {
		t.Fatal(out)
	}
	if out, code := run(t, repo, nil, "git", "init", "-q"); code != 0 {
		t.Fatal(out)
	}
	dir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "settings.json")
	install := func() {
		if out, code := run(t, repo, nil, bin, "init", "--home", home, "--harness", "claude,codex", "--no-ready"); code != 0 {
			t.Fatal(out)
		}
	}
	install()
	var doc struct {
		Hooks map[string]json.RawMessage `json:"hooks"`
	}
	if err := json.Unmarshal([]byte(readFile(t, path)), &doc); err != nil {
		t.Fatal(err)
	}
	delete(doc.Hooks, "PostToolUseFailure")
	legacy, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, legacy, 0600); err != nil {
		t.Fatal(err)
	}
	install()
	upgraded := readFile(t, path)
	install()
	if upgraded != readFile(t, path) {
		t.Fatal("upgrade not idempotent")
	}
	invoke := func(file, event string, payload map[string]any) string {
		t.Helper()
		var config struct {
			Hooks map[string][]struct{ Hooks []struct{ Command string } }
		}
		if err := json.Unmarshal([]byte(readFile(t, file)), &config); err != nil {
			t.Fatal(err)
		}
		groups := config.Hooks[event]
		if len(groups) != 1 || len(groups[0].Hooks) != 1 {
			t.Fatalf("%s: expected one handler, got %v", event, groups)
		}
		payload["hook_event_name"] = event
		payload["session_id"] = "upgrade-" + filepath.Base(file)
		payload["cwd"] = repo
		data, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("sh", "-c", groups[0].Hooks[0].Command)
		cmd.Env = append(os.Environ(), "HOME="+home, "TMPDIR="+home)
		cmd.Dir = repo
		cmd.Stdin = strings.NewReader(string(data))
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v: %s", event, err, out)
		}
		return string(out)
	}
	invoke(path, "SessionStart", map[string]any{})
	if err := os.WriteFile(filepath.Join(repo, "a.go"), []byte("package a\n"), 0600); err != nil {
		t.Fatal(err)
	}
	invoke(path, "PostToolUse", map[string]any{"tool_name": "Write", "tool_input": map[string]string{"file_path": "a.go"}})
	payload := map[string]any{"tool_name": "Bash", "tool_input": map[string]string{"command": "go test ./..."}, "tool_response": map[string]int{"exit_code": 0}}
	invoke(path, "PostToolUse", payload)
	stop := func(file string, warn bool) {
		t.Helper()
		out := invoke(file, "Stop", map[string]any{"last_assistant_message": "Done."})
		if strings.Contains(out, "additionalContext") != warn || strings.Contains(out, `"decision":"block"`) {
			t.Fatalf("expected warning=%t, got %s", warn, out)
		}
	}
	stop(path, false)
	delete(payload, "tool_response")
	payload["error"] = "Exit code 1"
	invoke(path, "PostToolUseFailure", payload)
	stop(path, true)
	stop(filepath.Join(home, ".codex", "hooks.json"), true)
}
