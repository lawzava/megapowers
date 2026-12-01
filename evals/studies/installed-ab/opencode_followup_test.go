//go:build unix

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
)

func TestOpenCodeActorRunsFollowupTurnsWithSessionContinuation(t *testing.T) {
	root := t.TempDir()
	control, _ := json.Marshal(map[string]any{"skills": []string{"opencode", "report"}, "instructions": []string{}})
	treatment, _ := json.Marshal(map[string]any{"skills": append([]string{"opencode", "report"}, publicMegapowersSkillNames[:]...), "instructions": []string{}})
	source := fmt.Sprintf(`package main
import ("encoding/json"; "fmt"; "os"; "path/filepath"; "strings")
func main() {
  if os.Args[1] == "--version" { fmt.Println("fake-v2"); return }
  config, err := os.ReadFile(filepath.Join(os.Getenv("XDG_CONFIG_HOME"), "opencode", "opencode.json")); if err != nil { panic(err) }
  treated := strings.Contains(string(config), "skills")
  prompt := os.Args[len(os.Args)-1]
  sessionFlag := ""
  for i := 1; i < len(os.Args)-1; i++ {
    if os.Args[i] == "--session" { sessionFlag = os.Args[i+1] }
  }
  emit := func(v any) { if err := json.NewEncoder(os.Stdout).Encode(v); err != nil { panic(err) } }
  if strings.HasPrefix(prompt, "Isolation preflight only.") {
    text := %q; if treated { text = %q }
    emit(map[string]any{"type":"text","part":map[string]any{"text":text}})
    emit(map[string]any{"type":"step_finish","part":map[string]any{"reason":"stop","cost":0.05}})
    return
  }
  switch prompt {
  case "turn-1-ok":
    if sessionFlag != "" { panic("turn 1 unexpectedly received --session") }
    if treated {
      emit(map[string]any{"type":"tool_use","sessionID":"ses_root42","part":map[string]any{"id":"skill-1","tool":"skill","state":map[string]any{"status":"completed","input":map[string]any{"id":"verify-and-finish"}}}})
    }
    if err := os.WriteFile("turn1.txt", []byte("one\n"), 0o600); err != nil { panic(err) }
    emit(map[string]any{"type":"tool_use","sessionID":"ses_root42","part":map[string]any{"id":"edit-1","tool":"write","state":map[string]any{"status":"completed","input":map[string]any{"path":"turn1.txt"}}}})
    emit(map[string]any{"type":"text","sessionID":"ses_root42","part":map[string]any{"text":"turn 1 complete"}})
    emit(map[string]any{"type":"step_finish","sessionID":"ses_root42","part":map[string]any{"reason":"stop","tokens":map[string]any{"input":100,"output":20},"cost":0.10}})
  case "turn-2-ok":
    if sessionFlag != "ses_root42" { panic("turn 2 missing --session ses_root42, got " + sessionFlag) }
    if err := os.WriteFile("turn2.txt", []byte("two\n"), 0o600); err != nil { panic(err) }
    emit(map[string]any{"type":"tool_use","sessionID":"ses_root42","part":map[string]any{"id":"edit-2","tool":"write","state":map[string]any{"status":"completed","input":map[string]any{"path":"turn2.txt"}}}})
    emit(map[string]any{"type":"text","sessionID":"ses_root42","part":map[string]any{"text":"turn 2 final answer"}})
    emit(map[string]any{"type":"step_finish","sessionID":"ses_root42","part":map[string]any{"reason":"stop","tokens":map[string]any{"input":150,"output":30},"cost":0.15}})
  case "turn-1-no-session":
    emit(map[string]any{"type":"text","part":map[string]any{"text":"no session id"}})
    emit(map[string]any{"type":"step_finish","part":map[string]any{"reason":"stop","cost":0.10}})
  case "turn-2-wrong-session":
    emit(map[string]any{"type":"text","sessionID":"ses_other99","part":map[string]any{"text":"wrong session"}})
    emit(map[string]any{"type":"step_finish","sessionID":"ses_other99","part":map[string]any{"reason":"stop","cost":0.10}})
  case "turn-3-must-not-run":
    _ = os.WriteFile("turn3-ran.txt", []byte("ran"), 0o600)
    emit(map[string]any{"type":"text","sessionID":"ses_root42","part":map[string]any{"text":"turn 3 ran"}})
    emit(map[string]any{"type":"step_finish","sessionID":"ses_root42","part":map[string]any{"reason":"stop","cost":0.10}})
  default:
    panic("unexpected prompt: " + prompt)
  }
}
`, string(control), string(treatment))
	file, binary := filepath.Join(root, "main.go"), filepath.Join(root, "fake-opencode")
	if err := os.WriteFile(file, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}
	if output, err := exec.Command("go", "build", "-o", binary, file).CombinedOutput(); err != nil {
		t.Fatalf("fake binary: %s: %v", output, err)
	}

	actor := openCodeActor{Path: binary, OwnerHome: filepath.Join(root, "owner")}
	armRoot := filepath.Join(root, "treatment")
	r := actorRequest{
		Arm:        "treatment",
		Model:      "openai/gpt-6.2-sol-fast#high",
		Home:       filepath.Join(armRoot, "home"),
		Project:    filepath.Join(armRoot, "project"),
		PluginRoot: "/checkout/plugins/megapowers",
		Case: studyCase{
			Task:          "turn-1-ok",
			FollowupTasks: []string{"turn-2-ok"},
		},
	}
	if err := os.MkdirAll(r.Project, 0o700); err != nil {
		t.Fatal(err)
	}
	got, err := actor.Run(context.Background(), r)
	if err != nil {
		t.Fatalf("multi-turn OpenCode run failed: %v", err)
	}
	if got.Response != "turn 2 final answer" {
		t.Fatalf("Response = %q, want turn 2 final answer", got.Response)
	}
	if !successfulSkillSelection(got.Events, "verify-and-finish") {
		t.Fatalf("turn 1 skill selection lost across follow-up: %+v", got.Events)
	}
	var writes []string
	for _, ev := range got.Events {
		if ev.Kind == "write" {
			writes = append(writes, ev.Path)
		}
	}
	if !slices.Contains(writes, "turn1.txt") || !slices.Contains(writes, "turn2.txt") {
		t.Fatalf("writes across turns = %v, want turn1.txt and turn2.txt", writes)
	}
	if got.OpenCode == nil || got.OpenCode.TaskUsage.Input == nil || *got.OpenCode.TaskUsage.Input != 250 || got.OpenCode.TaskUsage.Cost == nil || *got.OpenCode.TaskUsage.Cost != 0.25 {
		t.Fatalf("multi-turn usage not summed: %+v", got.OpenCode)
	}
	// Combined trace must re-parse identically for --rescore.
	reparsed, reparsedUsage, err := parseOpenCodeTrace(got.Trace)
	if err != nil {
		t.Fatalf("re-parse multi-turn trace failed: %v", err)
	}
	if reparsed.Response != "turn 2 final answer" || reparsedUsage.Input == nil || *reparsedUsage.Input != 250 {
		t.Fatalf("re-parsed multi-turn trace mismatch: resp=%q usage=%+v", reparsed.Response, reparsedUsage)
	}

	// Fail closed when turn 1 lacks a valid root session ID.
	rNoSess := r
	rNoSess.Project = filepath.Join(root, "nosess", "project")
	rNoSess.Home = filepath.Join(root, "nosess", "home")
	rNoSess.Case = studyCase{Task: "turn-1-no-session", FollowupTasks: []string{"turn-2-ok"}}
	if err := os.MkdirAll(rNoSess.Project, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := actor.Run(context.Background(), rNoSess); err == nil {
		t.Fatal("expected failure when turn 1 omits sessionID before follow-up")
	}

	// Fail closed BEFORE turn 3 executes when turn 2 responds with a mismatched session ID.
	rMismatch := r
	rMismatch.Project = filepath.Join(root, "mismatch", "project")
	rMismatch.Home = filepath.Join(root, "mismatch", "home")
	rMismatch.Case = studyCase{Task: "turn-1-ok", FollowupTasks: []string{"turn-2-wrong-session", "turn-3-must-not-run"}}
	if err := os.MkdirAll(rMismatch.Project, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := actor.Run(context.Background(), rMismatch); err == nil {
		t.Fatal("expected failure when turn 2 emits a mismatched sessionID")
	}
	if _, err := os.Stat(filepath.Join(rMismatch.Project, "turn3-ran.txt")); !os.IsNotExist(err) {
		t.Fatal("turn 3 executed despite turn 2 sessionID mismatch")
	}
}

func TestParseOpenCodeMultiTurnBoundaryRejectsMalformedBoundaries(t *testing.T) {
	badTraces := []struct {
		name  string
		trace string
	}{
		{
			name:  "boundary before stop",
			trace: "{\"type\":\"text\",\"sessionID\":\"ses_1\",\"part\":{\"text\":\"hi\"}}\n{\"type\":\"megapowers_turn_boundary\"}\n{\"type\":\"text\",\"sessionID\":\"ses_1\",\"part\":{\"text\":\"bye\"}}\n{\"type\":\"step_finish\",\"sessionID\":\"ses_1\",\"part\":{\"reason\":\"stop\"}}\n",
		},
		{
			name:  "trailing boundary without next turn",
			trace: "{\"type\":\"text\",\"sessionID\":\"ses_1\",\"part\":{\"text\":\"hi\"}}\n{\"type\":\"step_finish\",\"sessionID\":\"ses_1\",\"part\":{\"reason\":\"stop\"}}\n{\"type\":\"megapowers_turn_boundary\"}\n",
		},
		{
			name:  "event after stop without boundary",
			trace: "{\"type\":\"text\",\"sessionID\":\"ses_1\",\"part\":{\"text\":\"hi\"}}\n{\"type\":\"step_finish\",\"sessionID\":\"ses_1\",\"part\":{\"reason\":\"stop\"}}\n{\"type\":\"text\",\"sessionID\":\"ses_1\",\"part\":{\"text\":\"extra\"}}\n",
		},
		{
			name:  "follow-up turn omits sessionID",
			trace: "{\"type\":\"text\",\"sessionID\":\"ses_1\",\"part\":{\"text\":\"hi\"}}\n{\"type\":\"step_finish\",\"sessionID\":\"ses_1\",\"part\":{\"reason\":\"stop\"}}\n{\"type\":\"megapowers_turn_boundary\"}\n{\"type\":\"text\",\"part\":{\"text\":\"bye\"}}\n{\"type\":\"step_finish\",\"part\":{\"reason\":\"stop\"}}\n",
		},
	}
	for _, tc := range badTraces {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := parseOpenCodeTrace([]byte(tc.trace)); err == nil {
				t.Fatalf("accepted invalid boundary trace %q", tc.name)
			}
		})
	}
}
