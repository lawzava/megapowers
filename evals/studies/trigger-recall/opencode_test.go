//go:build unix

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestOpenCodeTriggerSupport(t *testing.T) {
	root, err := locateRoot("")
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := loadCatalog(root)
	if err != nil {
		t.Fatal(err)
	}
	only, err := loadUserInvokedOnlySkills(root, catalog, "opencode")
	if err != nil {
		t.Fatal(err)
	}
	if !only["close-off"] || !only["grill-me"] || only["work-sync"] {
		t.Fatalf("opencode explicit-only = %+v", only)
	}
	prompt := promptForHarness(probeCase{Kind: "explicit", Prompt: "Run $megapowers:grill-me on this plan."}, "opencode")
	if strings.Contains(prompt, "$megapowers:") || !strings.Contains(prompt, "grill-me") {
		t.Fatalf("opencode explicit prompt = %q", prompt)
	}

	home := t.TempDir()
	owner := filepath.Join(t.TempDir(), "owner")
	env, err := prepareOpenCodeTriggerEnv(actorRequest{
		Model:      "openai/gpt-6.2-sol-fast#high",
		Home:       home,
		PluginRoot: "/repo/plugins/megapowers",
	}, owner)
	if err != nil {
		t.Fatal(err)
	}
	joinedEnv := "\n" + strings.Join(env, "\n") + "\n"
	wantHome := "\nHOME=" + filepath.Join(owner, ".local", "share", "megapowers-eval", "home") + "\n"
	wantData := "\nXDG_DATA_HOME=" + filepath.Join(owner, ".local", "share", "megapowers-eval", "data") + "\n"
	wantCfg := "\nXDG_CONFIG_HOME=" + filepath.Join(home, "config") + "\n"
	if !strings.Contains(joinedEnv, wantHome) || !strings.Contains(joinedEnv, wantData) || !strings.Contains(joinedEnv, wantCfg) {
		t.Fatalf("opencode trigger env missing owner login store or isolated config:\n%s", joinedEnv)
	}
	if strings.Contains(joinedEnv, "OPENCODE_CLAUDE_PATH=") {
		t.Fatalf("openai model received claude routing env:\n%s", joinedEnv)
	}
	claudeEnv, err := prepareOpenCodeTriggerEnv(actorRequest{
		Model:      "claude-agent/opus",
		Home:       t.TempDir(),
		PluginRoot: "/repo/plugins/megapowers",
	}, owner)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains("\n"+strings.Join(claudeEnv, "\n")+"\n", "\nOPENCODE_CLAUDE_PATH="+filepath.Join(owner, ".local", "share", "megapowers-eval", "bin", "claude")+"\n") {
		t.Fatalf("claude model missing OPENCODE_CLAUDE_PATH: %v", claudeEnv)
	}
	cfgBytes, err := os.ReadFile(filepath.Join(home, "config", "opencode", "opencode.json"))
	if err != nil || !strings.Contains(string(cfgBytes), "/repo/plugins/megapowers/skills") || !strings.Contains(string(cfgBytes), `"share":"disabled"`) || !strings.Contains(string(cfgBytes), `"update":"disable"`) {
		t.Fatalf("config missing skills or isolation flags: %v %s", err, cfgBytes)
	}

	// Verify real captured v2.2.6 skill events (state.input.id) parse cleanly.
	for _, fixture := range []string{"opencode-v2.2.6-sol-skill.json", "opencode-v2.2.6-opus-skill.json"} {
		data, err := os.ReadFile(filepath.Join(root, "evals/studies/installed-ab/testdata", fixture))
		if err != nil {
			t.Fatal(err)
		}
		var compact bytes.Buffer
		if err := json.Compact(&compact, data); err != nil {
			t.Fatal(err)
		}
		trace := compact.String() + "\n" +
			`{"type":"text","part":{"text":"DONE"}}` + "\n" +
			`{"type":"step_finish","part":{"reason":"stop"}}` + "\n"
		resp, events, err := parseOpenCodeTriggerTrace([]byte(trace))
		if err != nil {
			t.Fatalf("%s failed: %v", fixture, err)
		}
		if resp != "DONE" || len(events) != 1 || events[0].Path != "safe-effects" || events[0].RC != 0 {
			t.Fatalf("%s parsed resp=%q events=%+v", fixture, resp, events)
		}
	}

	// Reject error-only, truncated, incomplete-tool, and stray post-stop traces.
	badTraces := []struct {
		name  string
		trace string
	}{
		{"error only", `{"type":"error","part":{"text":"boom"}}` + "\n"},
		{"missing stop", `{"type":"text","part":{"text":"partial"}}` + "\n"},
		{"missing text", `{"type":"step_finish","part":{"reason":"stop"}}` + "\n"},
		{"incomplete tool", `{"type":"tool_use","part":{"id":"c1","tool":"skill","state":{"status":"running","input":{"id":"safe-effects"}}}}` + "\n" + `{"type":"text","part":{"text":"done"}}` + "\n" + `{"type":"step_finish","part":{"reason":"stop"}}` + "\n"},
		{"post stop text without step_start", `{"type":"text","part":{"text":"done"}}` + "\n" + `{"type":"step_finish","part":{"reason":"stop"}}` + "\n" + `{"type":"text","part":{"text":"extra"}}` + "\n"},
		{"post stop tool without step_start", `{"type":"text","part":{"text":"done"}}` + "\n" + `{"type":"step_finish","part":{"reason":"stop"}}` + "\n" + `{"type":"tool_use","part":{"id":"c2","tool":"skill","state":{"status":"completed","input":{"id":"safe-effects"}}}}` + "\n"},
		{"post stop step_start without closing stop", `{"type":"text","part":{"text":"waiting"}}` + "\n" + `{"type":"step_finish","part":{"reason":"stop"}}` + "\n" + `{"type":"step_start"}` + "\n" + `{"type":"text","part":{"text":"partial continuation"}}` + "\n"},
		{"background_wait without closing stop", `{"type":"text","part":{"text":"waiting"}}` + "\n" + `{"type":"step_finish","part":{"reason":"stop"}}` + "\n" + `{"type":"background_wait","jobs":[{"id":"sh_1","kind":"shell"}]}` + "\n"},
		{"background_wait followed by stray text without step_start", `{"type":"text","part":{"text":"waiting"}}` + "\n" + `{"type":"step_finish","part":{"reason":"stop"}}` + "\n" + `{"type":"background_wait","jobs":[{"id":"sh_1","kind":"shell"}]}` + "\n" + `{"type":"text","part":{"text":"stray"}}` + "\n" + `{"type":"step_finish","part":{"reason":"stop"}}` + "\n"},
		{"malformed json", "not-json\n"},
	}
	for _, tc := range badTraces {
		if _, _, err := parseOpenCodeTriggerTrace([]byte(tc.trace)); err == nil {
			t.Errorf("accepted invalid OpenCode trace %q", tc.name)
		}
	}

	// Accept a clean background_wait + step_start continuation after step_finish(stop)
	// (OpenCode v2.4.3 emits background_wait before resuming after a backgrounded shell),
	// retaining earlier skill selections while returning the final step's text.
	contTrace := strings.Join([]string{
		`{"type":"step_start"}`,
		`{"type":"tool_use","part":{"id":"c1","tool":"skill","state":{"status":"completed","input":{"id":"writing-agent-instructions"}}}}`,
		`{"type":"text","part":{"text":"waiting for background check"}}`,
		`{"type":"step_finish","part":{"reason":"stop"}}`,
		`{"type":"background_wait","jobs":[{"id":"sh_1","kind":"shell"}]}`,
		`{"type":"step_start"}`,
		`{"type":"text","part":{"text":"final scoped AGENTS.md summary"}}`,
		`{"type":"step_finish","part":{"reason":"stop"}}`,
	}, "\n") + "\n"
	contResp, contEvents, err := parseOpenCodeTriggerTrace([]byte(contTrace))
	if err != nil {
		t.Fatalf("valid continuation trace failed: %v", err)
	}
	if contResp != "final scoped AGENTS.md summary" || len(contEvents) != 1 || contEvents[0].Path != "writing-agent-instructions" {
		t.Fatalf("continuation parsed resp=%q events=%+v", contResp, contEvents)
	}

	// Verify openCodeTriggerActor.Run preserves raw stdout trace bytes on parse failure.
	fakeBin := filepath.Join(t.TempDir(), "fake-opencode")
	fakeOut := `{"type":"text","part":{"text":"done"}}` + "\n" + `{"type":"step_finish","part":{"reason":"stop"}}` + "\n" + `{"type":"text","part":{"text":"stray"}}` + "\n"
	script := "#!/bin/sh\nprintf '%s' '" + fakeOut + "'\n"
	if err := os.WriteFile(fakeBin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	res, runErr := (openCodeTriggerActor{Path: fakeBin, OwnerHome: owner}).Run(t.Context(), actorRequest{
		Model:      "openai/gpt-6.2-sol-fast#high",
		Home:       t.TempDir(),
		Project:    t.TempDir(),
		PluginRoot: "/repo/plugins/megapowers",
		Case:       probeCase{ID: "diag", Prompt: "hi"},
	})
	if runErr == nil {
		t.Fatal("expected parse error from stray post-stop text")
	}
	if string(res.Trace) != fakeOut {
		t.Fatalf("Run dropped raw trace on parse error: got %q, want %q", string(res.Trace), fakeOut)
	}

	// Verify effort derivation and conflict rejection.
	if got, err := resolveOpenCodeTriggerEffort("openai/gpt-6.2-sol-fast#high", ""); err != nil || got != "high" {
		t.Fatalf("derived effort = %q %v", got, err)
	}
	if _, err := resolveOpenCodeTriggerEffort("openai/gpt-6.2-sol-fast#high", "medium"); err == nil {
		t.Fatal("accepted conflicting --effort medium against #high model")
	}
	if _, err := resolveOpenCodeTriggerEffort("claude-agent/opus", "high"); err == nil {
		t.Fatal("accepted conflicting --effort high against unsuffixed provider-default model")
	}
}

func TestOpenCodePublishedRowsUsePortableModelID(t *testing.T) {
	root, err := locateRoot("")
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := loadCatalog(root)
	if err != nil {
		t.Fatal(err)
	}
	out := t.TempDir()
	cases := casesFile{
		SchemaVersion: "1",
		Cases: []probeCase{{
			ID:         "work-sync-portable-model",
			Kind:       "verbatim",
			Expected:   "work-sync",
			Prompt:     "Catch me up across live threads.",
			Provenance: "unit test",
		}},
	}
	var gates gatesFile
	gates.SchemaVersion = "1"
	gates.Mode = "report"
	gates.Acceptance.MinimumReps = 1
	gates.Acceptance.DefaultMinRecall = 0.6
	gates.Acceptance.DefaultMaxFalseSelectionRate = 0.34
	opts := runOptions{
		Harness:      "opencode",
		Model:        "openai/gpt-6.2-sol-fast#high",
		Effort:       "high",
		Repo:         root,
		Out:          out,
		TempRoot:     t.TempDir(),
		Timestamp:    time.Date(2026, 12, 1, 18, 0, 0, 0, time.UTC),
		Reps:         1,
		ActorTimeout: time.Minute,
		BrokerHash:   "sha256:" + strings.Repeat("a", 64),
	}
	rows, _, err := executeStudy(context.Background(), cases, gates, catalog, opts, scriptedActor{
		events:    map[string][]actorEvent{"work-sync-portable-model": {{Kind: "skill_selected", Path: "work-sync", RC: 0, Step: 1}}},
		responses: map[string]string{"work-sync-portable-model": "Summary ready."},
	})
	if err != nil {
		t.Fatalf("executeStudy failed: %v", err)
	}
	if len(rows) != 1 || rows[0].Harness.Model != "openai/gpt-6.2-sol-fast-high" {
		t.Fatalf("published row harness.model = %q, want openai/gpt-6.2-sol-fast-high", rows[0].Harness.Model)
	}
	if err := strictScore(root, filepath.Join(out, "publish", "results.jsonl")); err != nil {
		t.Fatalf("strictScore rejected published OpenCode trigger-recall row: %v", err)
	}
}
