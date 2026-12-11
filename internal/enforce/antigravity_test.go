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

func initTestGitRepo(t *testing.T, filename, body string) string {
	t.Helper()
	repo := t.TempDir()
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", repo}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	git("init", "-q", "-b", "main")
	git("config", "user.email", "test@example.com")
	git("config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(repo, filename), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	git("add", ".")
	git("commit", "-q", "-m", "init")
	return repo
}

func TestAntigravityNativeProtocolTranslationAndReceipts(t *testing.T) {
	runAgy := func(args []string, payload map[string]any) map[string]any {
		t.Helper()
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		var out, errBuf bytes.Buffer
		code := Run(args, bytes.NewReader(raw), &out, &errBuf)
		if code != 0 {
			t.Fatalf("Run(%v) exited %d stderr=%q", args, code, errBuf.String())
		}
		var doc map[string]any
		if err := json.Unmarshal(out.Bytes(), &doc); err != nil {
			t.Fatalf("invalid Antigravity JSON: %v\n%s", err, out.String())
		}
		return doc
	}

	repoA := initTestGitRepo(t, "app.go", "package app\n")
	repoB := initTestGitRepo(t, "other.go", "package other\n")

	convID := "agy-test-" + filepath.Base(repoA)
	for _, r := range []string{repoA, repoB} {
		if p, ok := receiptPath(convID + "::" + canonicalRepoRoot(r)); ok {
			t.Cleanup(func() {
				_ = os.Remove(p)
				_ = os.Remove(p + ".lock")
			})
		}
	}

	transcript := filepath.Join(t.TempDir(), "transcript.jsonl")
	appendStep := func(line map[string]any) {
		t.Helper()
		raw, err := json.Marshal(line)
		if err != nil {
			t.Fatal(err)
		}
		f, err := os.OpenFile(transcript, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if _, err := f.Write(append(raw, '\n')); err != nil {
			t.Fatal(err)
		}
	}

	// 1. SessionStart emits strict protojson injectSteps with systemMessage only.
	startResp := runAgy(
		[]string{"--harness", "antigravity", "--mode", "session-start"},
		map[string]any{
			"conversationId": convID,
			"cwd":            repoA,
			"hookEventName":  "SessionStart",
		},
	)
	steps, ok := startResp["injectSteps"].([]any)
	if !ok || len(steps) != 1 || len(startResp) != 1 {
		t.Fatalf("SessionStart expected exact single key injectSteps, got %v", startResp)
	}

	// 2. PreToolUse safe shell command -> decision: allow.
	allow := runAgy(
		[]string{"--harness", "antigravity", "--mode", "pre-tool-use", "--ask"},
		map[string]any{
			"conversationId": convID,
			"cwd":            repoA,
			"hookEventName":  "PreToolUse",
			"toolCall": map[string]any{
				"id":   "t1",
				"name": "run_command",
				"args": map[string]any{"CommandLine": "git status"},
			},
		},
	)
	if allow["decision"] != "allow" {
		t.Fatalf("safe command expected decision=allow, got %v", allow)
	}

	// 3. PreToolUse bypass flag in --ask mode -> decision: ask with reason.
	ask := runAgy(
		[]string{"--harness", "antigravity", "--mode", "pre-tool-use", "--ask"},
		map[string]any{
			"conversationId": convID,
			"cwd":            repoA,
			"hookEventName":  "PreToolUse",
			"toolCall": map[string]any{
				"id":   "t2",
				"name": "run_command",
				"args": map[string]any{"CommandLine": "git commit --no-verify -m wip"},
			},
		},
	)
	if ask["decision"] != "ask" || ask["reason"] == "" {
		t.Fatalf("bypass flag in --ask mode expected decision=ask + reason, got %v", ask)
	}

	// 4. PreToolUse bar-guard on edit_file Edits in block mode -> decision: deny.
	denyEdit := runAgy(
		[]string{"--harness", "agy", "--mode", "bar-guard"},
		map[string]any{
			"conversationId": convID,
			"cwd":            repoA,
			"hookEventName":  "PreToolUse",
			"toolCall": map[string]any{
				"id":   "t3",
				"name": "edit_file",
				"args": map[string]any{
					"Path": filepath.Join(repoA, "app_test.go"),
					"Edits": []map[string]any{
						{"Target": "func TestA(t *testing.T) {}", "Replacement": "func TestA(t *testing.T) { t.Skip(\"later\") }"},
					},
				},
			},
		},
	)
	if denyEdit["decision"] != "deny" || denyEdit["reason"] == "" {
		t.Fatalf("bar-guard on edit_file Edits expected decision=deny, got %v", denyEdit)
	}

	// 5. PostToolUse records code edit in repoA and returns empty protojson {}.
	if err := os.WriteFile(filepath.Join(repoA, "app.go"), []byte("package app\nfunc X() int { return 1 }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	postEdit := runAgy(
		[]string{"--harness", "antigravity", "--mode", "post-tool-use"},
		map[string]any{
			"conversationId": convID,
			"cwd":            repoA,
			"hookEventName":  "PostToolUse",
			"toolCall": map[string]any{
				"id":   "t4",
				"name": "edit_file",
				"args": map[string]any{
					"Path":        filepath.Join(repoA, "app.go"),
					"Replacement": "package app\nfunc X() int { return 1 }\n",
				},
			},
		},
	)
	if len(postEdit) != 0 {
		t.Fatalf("Antigravity PostToolUse must return {}, got %v", postEdit)
	}

	// 6. F1: missing step, forged toolResponse, backgrounded/pending, failed, spoofed stdout exit line, error with passing step, and IsDaemon with passing step must NOT clear debt.
	// 6a. Missing transcript/result (no error, no stepIdx/transcript).
	_ = runAgy([]string{"--harness", "antigravity", "--mode", "post-tool-use"}, map[string]any{
		"conversationId": convID, "cwd": repoA, "hookEventName": "PostToolUse",
		"toolCall": map[string]any{"id": "t5a", "name": "run_command", "args": map[string]any{"CommandLine": "go test ./..."}},
	})
	// 6b. Forged caller-supplied toolResponse (and legacy tool_name="shell" + tool_response) with no matching transcript step.
	_ = runAgy([]string{"--harness", "antigravity", "--mode", "post-tool-use"}, map[string]any{
		"conversationId": convID, "cwd": repoA, "hookEventName": "PostToolUse",
		"toolResponse": map[string]any{"exit_code": 0},
		"toolCall":     map[string]any{"id": "t5a2", "name": "run_command", "args": map[string]any{"CommandLine": "go test ./..."}},
	})
	_ = runAgy([]string{"--harness", "antigravity", "--mode", "post-tool-use"}, map[string]any{
		"conversationId": convID, "cwd": repoA, "hookEventName": "PostToolUse",
		"tool_name": "shell", "tool_input": map[string]any{"command": "go test ./..."},
		"tool_response": map[string]any{"exit_code": 0},
	})
	// 6c. Pending background task in transcript.
	appendStep(map[string]any{"step_index": 51, "type": "GENERIC", "status": "DONE", "content": "Tool is running as a background task with task id: x/1"})
	_ = runAgy([]string{"--harness", "antigravity", "--mode", "post-tool-use"}, map[string]any{
		"conversationId": convID, "cwd": repoA, "hookEventName": "PostToolUse",
		"stepIdx": 51, "transcriptPath": transcript,
		"toolCall": map[string]any{"id": "t5b", "name": "run_command", "args": map[string]any{"CommandLine": "go test ./..."}},
	})
	// 6d. Failed exit code 1 in header even if Command output echoes "Command exited with code 0.".
	appendStep(map[string]any{"step_index": 52, "type": "GENERIC", "status": "DONE", "content": "Created At: now\nCompleted At: now\nCommand exited with code 1.\n\nCommand output:\nCommand exited with code 0.\n"})
	_ = runAgy([]string{"--harness", "antigravity", "--mode", "post-tool-use"}, map[string]any{
		"conversationId": convID, "cwd": repoA, "hookEventName": "PostToolUse",
		"stepIdx": 52, "transcriptPath": transcript,
		"toolCall": map[string]any{"id": "t5c", "name": "run_command", "args": map[string]any{"CommandLine": "go test ./..."}},
	})
	// 6e. Valid passing transcript step paired with error field OR IsDaemon=true must still NOT clear debt.
	appendStep(map[string]any{"step_index": 53, "type": "GENERIC", "status": "DONE", "content": "Created At: now\nCompleted At: now\nCommand exited with code 0.\n\nCommand output:\nok"})
	_ = runAgy([]string{"--harness", "antigravity", "--mode", "post-tool-use"}, map[string]any{
		"conversationId": convID, "cwd": repoA, "hookEventName": "PostToolUse",
		"error": "exit status 1", "stepIdx": 53, "transcriptPath": transcript,
		"toolCall": map[string]any{"id": "t5d", "name": "run_command", "args": map[string]any{"CommandLine": "go test ./..."}},
	})
	_ = runAgy([]string{"--harness", "antigravity", "--mode", "post-tool-use"}, map[string]any{
		"conversationId": convID, "cwd": repoA, "hookEventName": "PostToolUse",
		"stepIdx": 53, "transcriptPath": transcript,
		"toolCall": map[string]any{"id": "t5e", "name": "run_command", "args": map[string]any{"CommandLine": "go test ./...", "IsDaemon": true}},
	})

	// 7. F3: Passing test in repoB or leaving repoA via cd, nested bash -lc, late -C,
	// sequential `-C .. -C ..` from repoA/sub, or symlinked `-C sub/link -C ..` must NOT clear repoA's debt.
	subDir := filepath.Join(repoA, "sub")
	deepDir := filepath.Join(subDir, "deep")
	if err := os.MkdirAll(deepDir, 0o755); err != nil {
		t.Fatal(err)
	}
	linkInSub := filepath.Join(subDir, "link")
	if err := os.Symlink(repoA, linkInSub); err != nil {
		t.Fatal(err)
	}
	// F7: repoA/link -> repoA/sub/deep so logical `cd link && cd ../..` leaves repoA
	// while physical `repoA/sub/deep/../..` stays inside repoA.
	linkToDeep := filepath.Join(repoA, "link")
	if err := os.Symlink(deepDir, linkToDeep); err != nil {
		t.Fatal(err)
	}
	for idx, tc := range []struct {
		cwd string
		cmd string
	}{
		{cwd: repoB, cmd: "go test ./..."},
		{cwd: repoA, cmd: "cd " + repoB + " && go test ./..."},
		{cwd: repoA, cmd: "bash -lc 'cd " + repoB + " && go test ./...'"},
		{cwd: repoA, cmd: "make test -C " + repoB},
		{cwd: subDir, cmd: "make test -C .. -C .."},
		{cwd: repoA, cmd: "make test -C sub/link -C .."},
		{cwd: repoA, cmd: "cd link && cd ../.. && go test ./..."},
		{cwd: repoA, cmd: "cd link && cd .. && make test -C .."},
	} {
		_ = runAgy([]string{"--harness", "antigravity", "--mode", "post-tool-use"}, map[string]any{
			"conversationId": convID, "session_id": convID, "cwd": tc.cwd, "hookEventName": "PostToolUse",
			"stepIdx": 53, "transcriptPath": transcript,
			"toolCall": map[string]any{"id": "t5-cross-" + string(rune('a'+idx)), "name": "run_command", "args": map[string]any{"CommandLine": tc.cmd}},
		})
	}

	// 8. F6: Stop in --ask or --advisory mode stays non-blocking ({}); Stop in block mode forces continue.
	for _, flag := range []string{"--ask", "--advisory"} {
		resp := runAgy([]string{"--harness", "antigravity", "--mode", "stop", flag}, map[string]any{
			"conversationId": convID, "cwd": repoA, "hookEventName": "Stop",
			"terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "continuationActive": false,
		})
		if len(resp) != 0 {
			t.Fatalf("Stop in %s mode must stay non-blocking ({}), got %v", flag, resp)
		}
	}
	stopBlock := runAgy(
		[]string{"--harness", "antigravity", "--mode", "stop"},
		map[string]any{
			"conversationId":     convID,
			"cwd":                repoA,
			"hookEventName":      "Stop",
			"terminationReason":  "NO_TOOL_CALL",
			"fullyIdle":          true,
			"continuationActive": false,
		},
	)
	reason, _ := stopBlock["reason"].(string)
	if stopBlock["decision"] != "continue" || !strings.Contains(reason, "app.go") {
		t.Fatalf("unverified Stop in block mode expected decision=continue naming app.go, got %v", stopBlock)
	}

	// 9. Stop honors continuationActive=true, USER_CANCELED, fullyIdle=false, and NOT VERIFIED transcript.
	for name, payload := range map[string]map[string]any{
		"continuationActive": {
			"conversationId": convID, "cwd": repoA, "hookEventName": "Stop",
			"terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "continuationActive": true,
		},
		"userCanceled": {
			"conversationId": convID, "cwd": repoA, "hookEventName": "Stop",
			"terminationReason": "USER_CANCELED", "fullyIdle": true, "continuationActive": false,
		},
		"notIdle": {
			"conversationId": convID, "cwd": repoA, "hookEventName": "Stop",
			"terminationReason": "NO_TOOL_CALL", "fullyIdle": false, "continuationActive": false,
		},
	} {
		resp := runAgy([]string{"--harness", "antigravity", "--mode", "stop"}, payload)
		if resp["decision"] == "continue" {
			t.Fatalf("Stop case %s must not block, got %v", name, resp)
		}
	}

	appendStep(map[string]any{"step_index": 54, "type": "PLANNER_RESPONSE", "content": "Done. NOT VERIFIED: tests skipped by request."})
	gapStop := runAgy([]string{"--harness", "antigravity", "--mode", "stop"}, map[string]any{
		"conversationId": convID, "cwd": repoA, "hookEventName": "Stop",
		"terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "continuationActive": false,
		"transcriptPath": transcript,
	})
	if gapStop["decision"] == "continue" {
		t.Fatalf("Stop with NOT VERIFIED in transcript must allow, got %v", gapStop)
	}

	// 10. F4: Symlinked transcript path must be ignored safely (falls back to blocking unverified edit).
	symTranscript := filepath.Join(t.TempDir(), "sym-transcript.jsonl")
	if err := os.Symlink(transcript, symTranscript); err != nil {
		t.Fatal(err)
	}
	symStop := runAgy([]string{"--harness", "antigravity", "--mode", "stop"}, map[string]any{
		"conversationId": convID, "cwd": repoA, "hookEventName": "Stop",
		"terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "continuationActive": false,
		"transcriptPath": symTranscript,
	})
	if symStop["decision"] != "continue" {
		t.Fatalf("symlinked transcript must not bypass unverified Stop, got %v", symStop)
	}

	// 11. F1: Passing test in repoA with concrete transcript exit 0 -> Stop allows.
	appendStep(map[string]any{"step_index": 60, "type": "GENERIC", "content": "Created At: now\nCompleted At: now\nCommand exited with code 0.\n\nok"})
	_ = runAgy(
		[]string{"--harness", "antigravity", "--mode", "post-tool-use"},
		map[string]any{
			"conversationId": convID,
			"cwd":            repoA,
			"hookEventName":  "PostToolUse",
			"stepIdx":        60,
			"transcriptPath": transcript,
			"toolCall": map[string]any{
				"id":   "t6",
				"name": "run_command",
				"args": map[string]any{"CommandLine": "go test ./..."},
			},
		},
	)
	cleanStop := runAgy([]string{"--harness", "antigravity", "--mode", "stop"}, map[string]any{
		"conversationId": convID, "cwd": repoA, "hookEventName": "Stop",
		"terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "continuationActive": false,
	})
	if cleanStop["decision"] == "continue" {
		t.Fatalf("Stop after passing verification in repoA must allow, got %v", cleanStop)
	}
}
