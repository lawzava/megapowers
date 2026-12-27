package enforce

import (
	"bufio"
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// parityCase is one line of testdata/enforce-parity.jsonl. The OpenCode
// plugin runs the same file in opencode/parity.test.mjs.
type parityCase struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Input struct {
		Command              string          `json:"command"`
		Background           bool            `json:"background"`
		ToolName             string          `json:"tool_name"`
		ToolInput            map[string]any  `json:"tool_input"`
		LastAssistantMessage string          `json:"last_assistant_message"`
		Receipt              *sessionReceipt `json:"receipt"`
		DirtyCodeFiles       []string        `json:"dirty_code_files"`
	} `json:"input"`
	Options struct {
		AllowExternal bool `json:"allow_external"`
	} `json:"options"`
	Expected struct {
		Blocked  bool   `json:"blocked"`
		Category string `json:"category"`
	} `json:"expected"`
}

func loadParityCorpus(t *testing.T) []parityCase {
	t.Helper()
	f, err := os.Open(filepath.Join("..", "..", "extras", "enforcement", "fixtures", "enforce-parity.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var cases []parityCase
	seen := map[string]bool{}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1<<20)
	for line := 1; sc.Scan(); line++ {
		text := strings.TrimSpace(sc.Text())
		if text == "" {
			continue
		}
		var c parityCase
		dec := json.NewDecoder(strings.NewReader(text))
		if err := dec.Decode(&c); err != nil {
			t.Fatalf("line %d: %v", line, err)
		}
		if c.ID == "" || seen[c.ID] {
			t.Fatalf("line %d: missing or duplicate id %q", line, c.ID)
		}
		seen[c.ID] = true
		cases = append(cases, c)
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	return cases
}

func TestParityCorpus(t *testing.T) {
	cases := loadParityCorpus(t)
	if len(cases) < 35 {
		t.Fatalf("parity corpus has %d cases, want at least 35", len(cases))
	}
	kinds := map[string]int{}
	for _, c := range cases {
		kinds[c.Kind]++
	}
	for _, k := range []string{"shell", "edit", "stop"} {
		if kinds[k] == 0 {
			t.Fatalf("parity corpus has no %s cases", k)
		}
	}
	for _, c := range cases {
		t.Run(c.ID, func(t *testing.T) {
			var input map[string]any
			mode := ""
			switch c.Kind {
			case "shell":
				mode = "pre-tool-use"
				allow := ""
				if c.Options.AllowExternal {
					allow = "1"
				}
				t.Setenv("MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL", allow)
				input = map[string]any{"hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": map[string]any{"command": c.Input.Command, "run_in_background": c.Input.Background}}
			case "edit":
				mode = "bar-guard"
				input = map[string]any{"hook_event_name": "PreToolUse", "tool_name": c.Input.ToolName, "tool_input": c.Input.ToolInput}
			case "stop":
				mode = "stop"
				tmp := t.TempDir()
				t.Setenv("TMPDIR", tmp)
				sessionID := "parity-" + c.ID
				repo := parityRepo(t, c.Input.DirtyCodeFiles)
				if c.Input.Receipt != nil {
					path, ok := receiptPath(sessionID)
					if !ok {
						t.Fatal("receipt path")
					}
					if _, err := ensureReceiptDir(true); err != nil {
						t.Fatal(err)
					}
					// The fixture receipt describes the whole session: its
					// baseline is the repository as it is now.
					r := newSessionReceipt(sessionID, repo)
					if !r.BaselineCaptured {
						t.Fatal("baseline not captured")
					}
					r.ModifiedCodeFiles = c.Input.Receipt.ModifiedCodeFiles
					r.UnverifiedCodeFiles = c.Input.Receipt.UnverifiedCodeFiles
					r.VerificationFresh = c.Input.Receipt.VerificationFresh
					if err := writeReceiptFile(path, r); err != nil {
						t.Fatal(err)
					}
				}
				input = map[string]any{"hook_event_name": "Stop", "session_id": sessionID, "cwd": repo, "last_assistant_message": c.Input.LastAssistantMessage}
			default:
				t.Fatalf("unknown kind %q", c.Kind)
			}
			raw, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			var stdout, stderr bytes.Buffer
			if code := run([]string{"--mode", mode}, bytes.NewReader(raw), &stdout, &stderr); code != 0 {
				t.Fatalf("exit %d: %s", code, stderr.String())
			}
			var resp hookResponse
			if err := json.Unmarshal(stdout.Bytes(), &resp); err != nil {
				t.Fatalf("decode %q: %v", stdout.String(), err)
			}
			blocked := resp.Decision == "block"
			if blocked != c.Expected.Blocked {
				t.Fatalf("blocked = %v, want %v; response %s", blocked, c.Expected.Blocked, stdout.String())
			}
			if c.Expected.Category != "" && !strings.Contains(resp.Reason, c.Expected.Category) {
				t.Fatalf("reason %q does not contain %q", resp.Reason, c.Expected.Category)
			}
		})
	}
}

// parityRepo returns a fresh Git repository whose untracked files are the
// case's dirty code files, so the no-receipt fallback reads real git status.
func parityRepo(t *testing.T, dirty []string) string {
	t.Helper()
	repo := t.TempDir()
	cmd := exec.Command("git", "-C", repo, "init", "-q")
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git init: %v: %s", err, out)
	}
	for _, p := range dirty {
		if err := os.WriteFile(filepath.Join(repo, p), []byte("// dirty\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return repo
}
