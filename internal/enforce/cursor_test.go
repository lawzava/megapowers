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

func TestCursorNativeProtocolTranslation(t *testing.T) {
	runCursor := func(args []string, payload string) map[string]any {
		t.Helper()
		var out, errBuf bytes.Buffer
		code := Run(args, strings.NewReader(payload), &out, &errBuf)
		if code != 0 {
			t.Fatalf("Run(%v) exited %d stderr=%q", args, code, errBuf.String())
		}
		var doc map[string]any
		if err := json.Unmarshal(out.Bytes(), &doc); err != nil {
			t.Fatalf("invalid cursor JSON: %v\n%s", err, out.String())
		}
		return doc
	}

	// 1. Safe shell command -> permission: allow.
	allow := runCursor(
		[]string{"--harness", "cursor", "--mode", "pre-tool-use"},
		`{"command":"git status","cwd":".","conversation_id":"cur-1"}`,
	)
	if allow["permission"] != "allow" {
		t.Fatalf("safe command expected permission=allow, got %v", allow)
	}

	// 2. Destructive shell command in block mode -> permission: deny with message.
	deny := runCursor(
		[]string{"--harness", "cursor", "--mode", "pre-tool-use"},
		`{"command":"git push --force origin main","cwd":".","conversation_id":"cur-1"}`,
	)
	if deny["permission"] != "deny" || deny["agent_message"] == "" || deny["user_message"] == "" {
		t.Fatalf("destructive command expected permission=deny + messages, got %v", deny)
	}

	// 3. Bypass flag in --ask mode -> permission: ask.
	ask := runCursor(
		[]string{"--harness", "cursor", "--mode", "pre-tool-use", "--ask"},
		`{"command":"git commit --no-verify -m wip","cwd":".","conversation_id":"cur-1"}`,
	)
	if ask["permission"] != "ask" || ask["agent_message"] == "" {
		t.Fatalf("bypass flag in --ask mode expected permission=ask, got %v", ask)
	}

	// 4. Cursor stop hook on dirty git repo using native workspace_roots (no cwd) -> followup_message naming dirty file.
	repo := t.TempDir()
	cmd := exec.Command("git", "-C", repo, "init", "-q", "-b", "main")
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git init: %v: %s", err, out)
	}
	if err := os.WriteFile(filepath.Join(repo, "app.go"), []byte("package app\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	stopPayload, _ := json.Marshal(map[string]any{
		"status":          "completed",
		"workspace_roots": []string{repo},
		"conversation_id": "cur-stop-dirty",
	})
	stopResp := runCursor([]string{"--harness", "cursor", "--mode", "stop", "--ask"}, string(stopPayload))
	msg, _ := stopResp["followup_message"].(string)
	if !strings.Contains(msg, "app.go") {
		t.Fatalf("dirty Cursor stop with workspace_roots expected followup_message mentioning app.go, got %v", stopResp)
	}
}
