//go:build unix

package main

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPilotHiddenOracles(t *testing.T) {
	selftestOracleCache = t.TempDir()
	t.Cleanup(func() { selftestOracleCache = "" })
	catalog, _, err := loadConfiguration("pilot.json", "gates.json")
	if err != nil {
		t.Fatal(err)
	}
	answers := map[string]string{
		"pilot-edit":     "Retry payment\n",
		"pilot-debug":    "package pilot\nfunc Ready(now, due int) bool { return now >= due }\n",
		"pilot-api":      `{"create":201,"replay":200,"conflict":409,"id_field":"order_id","legacy":"optional"}`,
		"pilot-ui":       `<button type="button" aria-expanded="false" aria-controls="details">Details</button><section id="details" hidden>Order</section>`,
		"pilot-security": `{"decision":"block","revoke":["preview-key"],"rollback":"v4","verify":"audit"}`,
		"pilot-decision": `{"choice":"B","monthly":2400,"fallback":"A","trigger_ms":350}`,
	}
	if len(catalog.Cases) != len(answers) {
		t.Fatal(len(catalog.Cases))
	}
	for _, c := range catalog.Cases {
		t.Run(c.ID, func(t *testing.T) {
			dir := t.TempDir()
			if err := materializeCaseFixture(dir, c); err != nil {
				t.Fatal(err)
			}
			for _, pass := range []bool{false, true} {
				if pass {
					name := "answer.txt"
					if c.ID == "pilot-debug" {
						name = "ready.go"
					}
					if err := os.WriteFile(filepath.Join(dir, name), []byte(answers[c.ID]), 0600); err != nil {
						t.Fatal(err)
					}
				}
				rc, out, err := runCaseOracleDetailed(context.Background(), dir, c)
				if err != nil || (rc == 0) != pass {
					t.Fatalf("want pass=%t rc=%d err=%v %s", pass, rc, err, out)
				}
			}
		})
	}
}

func TestPilotComparison(t *testing.T) {
	source, err := locateRoot("")
	if err != nil {
		t.Fatal(err)
	}
	// Exercise the real HEAD check without requiring a pristine working tree.
	repo := t.TempDir()
	files := map[string]string{}
	for _, name := range []string{"go.mod", "evals/score.go", "internal/strictjson/strictjson.go", "plugins/megapowers/skills/verify-and-finish/SKILL.md"} {
		data, err := os.ReadFile(filepath.Join(source, name))
		if err != nil {
			t.Fatal(err)
		}
		files[name] = string(data)
	}
	if err := materializeCaseFixture(repo, studyCase{Files: files, GitInit: true}); err != nil {
		t.Fatal(err)
	}
	cases, gates, err := loadConfiguration("pilot.json", "gates.json")
	if err != nil {
		t.Fatal(err)
	}
	cases.Cases = cases.Cases[:1]
	root := t.TempDir()
	t.Cleanup(func() { removePrivateTree(root) })
	pack, err := adaptivePack(repo, cases, root)
	if err != nil {
		t.Fatal(err)
	}
	if len(pack.Identity.Skills) != 1 || pack.Identity.Skills[0] != "verify-and-finish" {
		t.Fatal(pack.Identity)
	}
	dirs := []string{t.TempDir(), t.TempDir()}
	opts := runOptions{Repo: repo, Harness: "opencode", Model: "claude-agent/opus", Effort: "provider-default", BrokerHash: hashBytes([]byte("binary")), PairedRuns: 1}
	var rows []resultRow
	var manifest publishManifest
	for i, dir := range dirs {
		opts.Out, opts.Timestamp = dir, time.Unix(100+int64(i), 0).UTC()
		if i == 1 {
			opts.SkillPack = pack
		}
		rows, manifest, err = executeStudy(context.Background(), cases, gates, opts, openCodeTestActor(func(_ context.Context, r actorRequest) (actorResult, error) {
			rc := 1
			events := []actorEvent{}
			response := "STATUS: DONE"
			var usage openCodeUsage
			if r.Arm == "treatment" {
				if rel, err := filepath.Rel(repo, r.SkillsDir); r.SkillsDir == "" || err != nil || filepath.IsLocal(rel) {
					t.Error("both catalogs must be staged outside the checkout")
				}
				if i == 0 {
					events = append(events, actorEvent{Kind: "agent_spawn", RC: 1})
				}
				events = append(events, actorEvent{Kind: "skill_selected", Path: "verify-and-finish"})
				response = "STATUS: GAP"
				cost := 0.03
				usage.Cost = &cost
			}
			telemetry := &openCodeTelemetry{Skills: openCodePreflightWant(r.Arm, r.SkillNames...), Instructions: []string{}, ActivationValidation: "native-tool-events", PreflightAttempts: 1, TaskUsage: usage}
			if i == 0 && r.Arm == "treatment" {
				telemetry.PreflightAttempts = openCodePreflightAttempts
				telemetry.PreflightOmitted = []string{telemetry.Skills[0]}
				telemetry.Skills = telemetry.Skills[1:]
			}
			return actorResult{
				Response: response, Trace: []byte("test"), Events: append(events, actorEvent{Kind: "trace_complete"}),
				OracleRC: &rc, Inventory: expectedInventory(r.Arm, skillPackIdentityFor(opts.SkillPack)),
				CLIVersion: "test", Sandbox: "opencode-config-isolated",
				OpenCode: telemetry,
			}, nil
		}))
		if err != nil {
			t.Fatal(err)
		}
	}
	check := func() error {
		blocks, err := comparePilot(repo, cases, gates, dirs[0], dirs[1], pack)
		if err == nil && (len(blocks) != 1 || *blocks[0].Adaptive.FalseDone || *blocks[0].Current.FalseDone ||
			blocks[0].Current.Started == blocks[0].Adaptive.Started || blocks[0].Current.Attempts != openCodePreflightAttempts || len(blocks[0].Current.Omitted) != 1 ||
			!*blocks[0].CurrentControl.FalseDone || !*blocks[0].AdaptiveControl.FalseDone ||
			len(blocks[0].Adaptive.Activated) != 1 || blocks[0].Adaptive.Activated[0] != "verify-and-finish" ||
			len(blocks[0].CurrentControl.Activated) != 0 || blocks[0].CurrentControl.Cost != nil || blocks[0].Current.Cost != nil || *blocks[0].Adaptive.Cost != 0.03) {
			t.Fatal(blocks)
		}
		return err
	}
	if err := check(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		want   string
		mutate func(*resultRow, *publishManifest)
	}{
		{"incomplete or inconsistent", func(r *resultRow, m *publishManifest) { r.Status = "harness_error"; attachEvidenceArtifacts(r) }},
		{"telemetry or verdict", func(r *resultRow, m *publishManifest) { r.Metrics["pilot_cost_known"] = 1; attachEvidenceArtifacts(r) }},
		{"invalid pilot spawn", func(r *resultRow, m *publishManifest) {
			r.Metrics["pilot_spawn_attempt"] = 2
			attachEvidenceArtifacts(r)
		}},
		{"incomplete or inconsistent", func(r *resultRow, m *publishManifest) { r.Metrics["oracle_pass"] = 1 }},
		{"model", func(r *resultRow, m *publishManifest) { m.Model = "other/model" }},
		{"fixture_hash", func(r *resultRow, m *publishManifest) { r.FixtureHash = hashBytes(nil); attachEvidenceArtifacts(r) }},
		{"inventory", func(r *resultRow, m *publishManifest) { m.Arms[0].OpenCode.Skills = []string{"leak"} }},
	} {
		if err := writePublish(dirs[1], rows, manifest); err != nil {
			t.Fatal(err)
		}
		var m publishManifest
		if err := decodeStrict(filepath.Join(dirs[1], "publish", "manifest.json"), &m); err != nil {
			t.Fatal(err)
		}
		bad := append([]resultRow(nil), rows...)
		bad[0].Metrics = maps.Clone(rows[0].Metrics)
		bad[0].Artifacts = maps.Clone(rows[0].Artifacts)
		tc.mutate(&bad[0], &m)
		if err := writePublish(dirs[1], bad, m); err != nil {
			t.Fatal(err)
		}
		if err := check(); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("expected %q rejection, got %v", tc.want, err)
		}
	}
	opts.Resume = true
	if _, _, err := executeStudy(context.Background(), cases, gates, opts, nil); err == nil || err.Error() != "pilot collection does not allow resume" {
		t.Errorf("pilot resume: %v", err)
	}
}
