package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAuditCatalogDetectsTruncationAndOverlap(t *testing.T) {
	dir := t.TempDir()
	writeSkill := func(name, desc, body string) {
		t.Helper()
		p := filepath.Join(dir, name)
		if err := os.MkdirAll(p, 0o700); err != nil {
			t.Fatal(err)
		}
		content := "---\nname: " + name + "\ndescription: \"" + desc + "\"\n---\n\n" + body + "\n"
		if err := os.WriteFile(filepath.Join(p, "SKILL.md"), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeSkill("alpha", "Deploy releases safely and verify production changes. Not for local edits.", "# Alpha\nRun checks.")
	writeSkill("beta", "Deploy releases and verify production changes with audit logs. Not for local edits.", "# Beta\nCheck prod.")
	writeSkill("gamma", "Run specialized schema checks and extra verbose prose to exceed the 250 character listing budget easily so this synthetic test description triggers the truncation counter and reports a missing boundary clearly without any negative trigger clause attached here.", "# Gamma\nSchema checks.")

	rep, err := auditCatalog(dir, 0.25)
	if err != nil {
		t.Fatal(err)
	}
	if rep.TotalSkills != 3 || rep.Over250Count != 1 {
		t.Fatalf("counts: total=%d over250=%d", rep.TotalSkills, rep.Over250Count)
	}
	if len(rep.MissingBound) != 1 || rep.MissingBound[0] != "gamma" {
		t.Fatalf("missing boundary = %v, want [gamma]", rep.MissingBound)
	}
	if len(rep.Overlaps) != 1 || rep.Overlaps[0].Left != "alpha" || rep.Overlaps[0].Right != "beta" {
		t.Fatalf("overlaps = %+v", rep.Overlaps)
	}
}

func TestAuditLiveMegapowersCatalogIsClean(t *testing.T) {
	rep, err := auditCatalog(filepath.Join("..", "..", "..", "plugins", "megapowers", "skills"), 0.25)
	if err != nil {
		t.Fatal(err)
	}
	if rep.TotalSkills != 14 {
		t.Fatalf("total skills = %d, want 14", rep.TotalSkills)
	}
	if rep.Over250Count != 0 {
		t.Fatalf("over 250 chars = %d, want 0", rep.Over250Count)
	}
	if len(rep.MissingBound) != 0 {
		t.Fatalf("missing boundaries = %v", rep.MissingBound)
	}
}

func TestLoadAblationClassifiesBodyAndDescriptionLift(t *testing.T) {
	dir := t.TempDir()
	full := filepath.Join(dir, "full.jsonl")
	desc := filepath.Join(dir, "desc.jsonl")
	h := `{"name":"opencode","model":"claude-agent/opus","effort":"provider-default"}`
	meta := func(plugin string) string {
		return `"plugin_hash":"` + plugin + `","prompt_hash":"sha256:p1","fixture_hash":"sha256:f1"`
	}
	fullData := `{"case_id":"c1","block_id":"b1","arm":"control",` + meta("sha256:empty") + `,"harness":` + h + `,"metrics":{"outcome_success":0,"judge_outcome_success":0,"judge_error":0}}
{"case_id":"c1","block_id":"b1","arm":"treatment",` + meta("sha256:full") + `,"harness":` + h + `,"metrics":{"outcome_success":1,"judge_outcome_success":1,"judge_error":0}}
{"case_id":"c1","block_id":"b2","arm":"control",` + meta("sha256:empty") + `,"harness":` + h + `,"metrics":{"outcome_success":0,"judge_outcome_success":0,"judge_error":1}}
{"case_id":"c1","block_id":"b2","arm":"treatment",` + meta("sha256:full") + `,"harness":` + h + `,"metrics":{"outcome_success":1,"judge_outcome_success":1,"judge_error":0}}
{"case_id":"c2","block_id":"b1","arm":"control",` + meta("sha256:empty") + `,"harness":` + h + `,"metrics":{"outcome_success":0,"judge_outcome_success":0,"judge_error":0}}
{"case_id":"c2","block_id":"b1","arm":"treatment",` + meta("sha256:full") + `,"harness":` + h + `,"metrics":{"outcome_success":1,"judge_outcome_success":1,"judge_error":0}}
{"case_id":"c3","block_id":"b1","arm":"control",` + meta("sha256:empty") + `,"harness":` + h + `,"metrics":{"outcome_success":0,"judge_outcome_success":0,"judge_error":1}}
{"case_id":"c3","block_id":"b1","arm":"treatment",` + meta("sha256:full") + `,"harness":` + h + `,"metrics":{"outcome_success":1,"judge_outcome_success":1,"judge_error":0}}
`
	descData := `{"case_id":"c1","block_id":"b1","arm":"control",` + meta("sha256:empty") + `,"harness":` + h + `,"metrics":{"outcome_success":0,"judge_outcome_success":0,"judge_error":0}}
{"case_id":"c1","block_id":"b1","arm":"treatment",` + meta("sha256:desc") + `,"harness":` + h + `,"metrics":{"outcome_success":0,"judge_outcome_success":0,"judge_error":0}}
{"case_id":"c1","block_id":"b2","arm":"control",` + meta("sha256:empty") + `,"harness":` + h + `,"metrics":{"outcome_success":0,"judge_outcome_success":0,"judge_error":0}}
{"case_id":"c1","block_id":"b2","arm":"treatment",` + meta("sha256:desc") + `,"harness":` + h + `,"metrics":{"outcome_success":0,"judge_outcome_success":0,"judge_error":0}}
{"case_id":"c2","block_id":"b1","arm":"control",` + meta("sha256:empty") + `,"harness":` + h + `,"metrics":{"outcome_success":0,"judge_outcome_success":0,"judge_error":0}}
{"case_id":"c2","block_id":"b1","arm":"treatment",` + meta("sha256:desc") + `,"harness":` + h + `,"metrics":{"outcome_success":1,"judge_outcome_success":1,"judge_error":0}}
{"case_id":"c3","block_id":"b1","arm":"control",` + meta("sha256:empty") + `,"harness":` + h + `,"metrics":{"outcome_success":0,"judge_outcome_success":0,"judge_error":0}}
{"case_id":"c3","block_id":"b1","arm":"treatment",` + meta("sha256:desc") + `,"harness":` + h + `,"metrics":{"outcome_success":0,"judge_outcome_success":0,"judge_error":0}}
`
	if err := os.WriteFile(full, []byte(fullData), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(desc, []byte(descData), 0o600); err != nil {
		t.Fatal(err)
	}
	rows, status, err := loadAblation(full, desc, true)
	if err != nil {
		t.Fatal(err)
	}
	if status != "ok" || len(rows) != 3 || rows[0].FullPackN != 1 || rows[0].BodyLiftComment != "body-lift" || rows[1].BodyLiftComment != "description-only-lift" || rows[2].BodyLiftComment != "no-evidence" {
		t.Fatalf("ablation status=%q rows = %+v", status, rows)
	}
	// Passing identical full-pack file for both inputs must fail closed.
	if _, _, err := loadAblation(full, full, false); err == nil {
		t.Fatal("expected error when both ablation inputs share identical treatment plugin_hash")
	}

	// Disjoint case sets must report explicit no-evidence rather than silently omitting ablation.
	disjoint := filepath.Join(dir, "disjoint.jsonl")
	disjointData := `{"case_id":"other-case","block_id":"b1","arm":"control",` + meta("sha256:empty") + `,"harness":` + h + `,"metrics":{"outcome_success":0}}
{"case_id":"other-case","block_id":"b1","arm":"treatment",` + meta("sha256:desc") + `,"harness":` + h + `,"metrics":{"outcome_success":1}}
`
	if err := os.WriteFile(disjoint, []byte(disjointData), 0o600); err != nil {
		t.Fatal(err)
	}
	disjointRows, disjointStatus, err := loadAblation(full, disjoint, false)
	if err != nil || disjointStatus != "no-evidence" || len(disjointRows) != 0 {
		t.Fatalf("disjoint ablation = rows=%v status=%q err=%v, want empty + no-evidence", disjointRows, disjointStatus, err)
	}

	// Mismatched model provenance must fail closed.
	mismatch := filepath.Join(dir, "mismatch.jsonl")
	mismatchData := `{"case_id":"c1","block_id":"b1","arm":"control",` + meta("sha256:empty") + `,"harness":{"name":"opencode","model":"openai/gpt-6.2-sol-fast#high","effort":"high"},"metrics":{"outcome_success":0}}
{"case_id":"c1","block_id":"b1","arm":"treatment",` + meta("sha256:desc") + `,"harness":{"name":"opencode","model":"openai/gpt-6.2-sol-fast#high","effort":"high"},"metrics":{"outcome_success":1}}
`
	if err := os.WriteFile(mismatch, []byte(mismatchData), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := loadAblation(full, mismatch, false); err == nil {
		t.Fatal("expected provenance mismatch error between Opus and Sol ablation files")
	}
}
