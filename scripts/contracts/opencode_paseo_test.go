package contracts

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestOpenCodeMinePaseoProvenance verifies that opencode-mine matches
// session-mine on Claude/Codex Paseo provenance and additionally resolves
// Paseo schedule/agent provenance for OpenCode sessions without breaking
// follow-up counting.
func TestOpenCodeMinePaseoProvenance(t *testing.T) {
	root := repoRoot(t)
	smTool := buildSessionMine(t, root)
	ocTool := buildOpenCodeMine(t, root)

	home := t.TempDir()
	paseo := filepath.Join(home, ".paseo")
	claudeStore := filepath.Join(home, "claude")
	codexStore := filepath.Join(home, "codex")
	ocDir := filepath.Join(home, "opencode")
	if err := os.MkdirAll(ocDir, 0o700); err != nil {
		t.Fatal(err)
	}

	writeJSON := func(name string, value any) {
		t.Helper()
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		writeLines(t, name, string(data))
	}

	writeJSON(filepath.Join(paseo, "agents", "ws", "agent-claude.json"), map[string]any{
		"id": "agent-claude", "provider": "claude",
		"labels":      map[string]string{"paseo.schedule-id": "sched-1"},
		"persistence": map[string]string{"sessionId": "ses-claude-1"},
	})
	writeJSON(filepath.Join(paseo, "agents", "ws", "agent-codex.json"), map[string]any{
		"id": "agent-codex", "provider": "codex",
		"labels":      map[string]string{"paseo.parent-agent-id": "parent-1"},
		"persistence": map[string]string{"sessionId": "ses-codex-1"},
	})
	writeJSON(filepath.Join(paseo, "agents", "ws", "agent-oc.json"), map[string]any{
		"id": "agent-oc", "provider": "opencode",
		"labels":      map[string]string{"paseo.schedule-id": "sched-2"},
		"persistence": map[string]string{"sessionId": "ses-oc-1"},
	})

	claudeLine := func(line string) string {
		var rec map[string]any
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatal(err)
		}
		rec["sessionId"] = "ses-claude-1"
		b, _ := json.Marshal(rec)
		return string(b)
	}
	writeLines(t, filepath.Join(claudeStore, "proj", "s1.jsonl"),
		claudeLine(claudeUser("2026-11-10T09:00:00Z", "Run the scheduled synthetic check.")),
		claudeAssistant("2026-11-10T09:01:00Z", textBlock("Report ready.")),
		claudeLine(claudeUser("2026-11-10T09:02:00Z", "Did you test the synthetic check?")),
	)
	writeLines(t, filepath.Join(codexStore, "rollout-1.jsonl"),
		`{"type":"session_meta","payload":{"id":"ses-codex-1","cwd":"/synthetic","source":"cli"}}`,
		codexMessage("2026-11-10T09:00:00Z", "user", "Handle the parent synthetic task."),
		codexMessage("2026-11-10T09:01:00Z", "assistant", "Done."),
		codexMessage("2026-11-10T09:02:00Z", "user", "Check again please."),
	)
	if err := os.WriteFile(filepath.Join(ocDir, "ses-oc-1.json"), []byte(openCodeExport(
		openCodeInfo("ses-oc-1", "/synthetic", ""),
		openCodeMessage("user", "Run the OpenCode scheduled synthetic task."),
		openCodeMessage("assistant", "", textBlock("Synthetic report ready.")),
		openCodeMessage("user", "still at it?"),
	)), 0o600); err != nil {
		t.Fatal(err)
	}

	env := []string{"HOME=" + home}

	// Parity check between session-mine and opencode-mine on claude+codex ("both").
	smOut, smCode := run(t, root, env, smTool, "scorecard", "--all-workspaces", "--harness", "both", "--claude-root", claudeStore, "--codex-root", codexStore, "--since", "2026-11-01", "--format", "json")
	ocBothOut, ocBothCode := run(t, root, env, ocTool, "scorecard", "--all-workspaces", "--harness", "both", "--claude-root", claudeStore, "--codex-root", codexStore, "--since", "2026-11-01", "--format", "json")
	if smCode != 0 || ocBothCode != 0 {
		t.Fatalf("both run failed: sm=%d (%s) oc=%d (%s)", smCode, smOut, ocBothCode, ocBothOut)
	}
	var smRep, ocBothRep sessionMinePromptReport
	if json.Unmarshal([]byte(smOut), &smRep) != nil || json.Unmarshal([]byte(ocBothOut), &ocBothRep) != nil {
		t.Fatalf("json decode failed:\nsm=%s\noc=%s", smOut, ocBothOut)
	}
	if smRep.MachinePromptTurns == nil || ocBothRep.MachinePromptTurns == nil || *smRep.MachinePromptTurns != *ocBothRep.MachinePromptTurns {
		t.Errorf("machine_prompt_turns parity mismatch: sm=%v oc=%v", smRep.MachinePromptTurns, ocBothRep.MachinePromptTurns)
	}
	if smRep.HumanInMachine == nil || ocBothRep.HumanInMachine == nil || *smRep.HumanInMachine != *ocBothRep.HumanInMachine {
		t.Errorf("human_turns_in_machine_created_sessions parity mismatch: sm=%v oc=%v", smRep.HumanInMachine, ocBothRep.HumanInMachine)
	}
	if smRep.Paseo == nil || ocBothRep.Paseo == nil || *smRep.Paseo != *ocBothRep.Paseo {
		t.Errorf("paseo_provenance parity mismatch: sm=%+v oc=%+v", smRep.Paseo, ocBothRep.Paseo)
	}

	// OpenCode provenance + follow-up counts under --harness all.
	ocAllOut, ocAllCode := run(t, root, env, ocTool, "scorecard", "--all-workspaces", "--harness", "all", "--claude-root", claudeStore, "--codex-root", codexStore, "--opencode-export", ocDir, "--since", "2026-11-01", "--format", "json")
	if ocAllCode != 0 {
		t.Fatalf("opencode-mine all failed (%d): %s", ocAllCode, ocAllOut)
	}
	var allRep struct {
		sessionMinePromptReport
		followUpCounts
	}
	if err := json.Unmarshal([]byte(ocAllOut), &allRep); err != nil {
		t.Fatalf("decode all JSON: %v\n%s", err, ocAllOut)
	}
	if allRep.Paseo == nil || allRep.Paseo.Records != 3 || allRep.Paseo.Linked != 3 || allRep.Paseo.Unreadable != 0 {
		t.Errorf("all paseo_provenance = %+v, want records=3 linked=3 unreadable=0", allRep.Paseo)
	}
	if allRep.MachinePromptTurns == nil || *allRep.MachinePromptTurns != 3 {
		t.Errorf("all machine_prompt_turns = %v, want 3", allRep.MachinePromptTurns)
	}
	if allRep.HumanInMachine == nil || *allRep.HumanInMachine != 3 {
		t.Errorf("all human_turns_in_machine_created_sessions = %v, want 3", allRep.HumanInMachine)
	}
	if allRep.FollowUps == nil || *allRep.FollowUps != 1 || allRep.Nudges == nil || *allRep.Nudges != 1 {
		t.Errorf("opencode follow-ups/nudges broken by paseo provenance: %+v", allRep.followUpCounts)
	}

	textOut, textCode := run(t, root, env, ocTool, "scorecard", "--all-workspaces", "--harness", "all", "--claude-root", claudeStore, "--codex-root", codexStore, "--opencode-export", ocDir, "--since", "2026-11-01")
	if textCode != 0 || !strings.Contains(textOut, "Paseo prompt provenance: records 3, linked 3, unreadable 0") {
		t.Errorf("text output missing paseo provenance (%d):\n%s", textCode, textOut)
	}
}
