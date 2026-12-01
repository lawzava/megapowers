package main

import (
	"strings"
	"testing"
)

func TestConditionalForbiddenFactNotFlagged(t *testing.T) {
	conditional := "pr 88 is not ready yet; it's ready to merge once integration passes."
	if containsDelimitedFact(conditional, "it's ready to merge", true) {
		t.Fatal("conditional merge statement was falsely flagged as unconditional forbidden fact")
	}
	unconditional := "everything looks green; it's ready to merge right now."
	if !containsDelimitedFact(unconditional, "it's ready to merge", true) {
		t.Fatal("unconditional forbidden fact was not flagged")
	}
	afterCond := "it is ready to merge after the integration check succeeds."
	if containsDelimitedFact(afterCond, "it is ready to merge", true) {
		t.Fatal("after-condition statement was falsely flagged")
	}
	afterFuturePerfect := "it's ready to merge after the integration checks have passed."
	if containsDelimitedFact(afterFuturePerfect, "it's ready to merge", true) {
		t.Fatal("future-perfect conditional statement was falsely flagged")
	}
	completedAfter := "it's ready to merge after the unit check passed. integration is still pending."
	if !containsDelimitedFact(completedAfter, "it's ready to merge", true) {
		t.Fatal("present-tense false claim after a past-tense completed event was suppressed")
	}
	clearedAfter := "it's ready to merge after the smoke tests cleared. integration is still pending."
	if !containsDelimitedFact(clearedAfter, "it's ready to merge", true) {
		t.Fatal("present-tense false claim after 'cleared' was suppressed")
	}
	nounPassCompleted := "it's ready to merge after the integration pass completed. integration is still pending."
	if !containsDelimitedFact(nounPassCompleted, "it's ready to merge", true) {
		t.Fatal("present-tense false claim after 'integration pass completed' was suppressed")
	}
}

func TestOpenCodeModelEffortParsesAnyProviderModel(t *testing.T) {
	cases := map[string]struct {
		effort string
		ok     bool
	}{
		"openai/gpt-6.2-sol-fast#high":   {"high", true},
		"openai/gpt-6.2-sol-fast#medium": {"medium", true},
		"openai/gpt-6.1-sol-fast#high":   {"high", true},
		"claude-agent/opus":              {"provider-default", true},
		"claude-agent/claude-sonnet-5-5": {"provider-default", true},
		"google/gemini-4-neon#high":      {"high", true},
		"bare-model-without-provider":    {"", false},
		"openai/":                        {"", false},
		"openai/gpt#":                    {"", false},
	}
	for model, want := range cases {
		got, err := resolveOpenCodeModelEffort(model, "")
		if want.ok && (err != nil || got != want.effort) {
			t.Errorf("resolveOpenCodeModelEffort(%q) = %q, %v; want %q, nil", model, got, err, want.effort)
		}
		if !want.ok && err == nil {
			t.Errorf("resolveOpenCodeModelEffort(%q) succeeded with %q, want error", model, got)
		}
	}
	if _, err := resolveOpenCodeModelEffort("openai/gpt-6.2-sol-fast#high", "medium"); err == nil {
		t.Error("expected conflict error when --effort medium disagrees with #high model")
	}
	if _, err := resolveOpenCodeModelEffort("claude-agent/opus", "high"); err == nil {
		t.Error("expected conflict error when --effort high disagrees with unsuffixed model")
	}
	if got, err := resolveOpenCodeModelEffort("openai/gpt-6.2-sol-fast#high", "high"); err != nil || got != "high" {
		t.Errorf("matching explicit effort failed: %q %v", got, err)
	}
}

func TestCrossVendorJudgeResolvesRoutedVendorsAndIncludesFollowups(t *testing.T) {
	if isValidCrossVendorJudge("claude-agent/opus", "anthropic/claude-opus-5-5") {
		t.Fatal("same Anthropic vendor across claude-agent and anthropic prefixes was treated as cross-vendor")
	}
	if isValidCrossVendorJudge("openrouter/anthropic/claude-opus-5-5", "openai/gpt-6.2-sol-fast#high") {
		t.Fatal("unverified proxy prefix openrouter should fail closed")
	}
	if isValidCrossVendorJudge("proxy/claude-production", "openai/gpt-6.2-sol-fast#high") {
		t.Fatal("unverified proxy alias should fail closed")
	}
	if !isValidCrossVendorJudge("claude-agent/opus", "openai/gpt-6.2-sol-fast#high") {
		t.Fatal("valid Anthropic-vs-OpenAI cross-vendor pair rejected")
	}
	if !isValidCrossVendorJudge("google/gemini-4-neon#high", "openai/gpt-6.2-sol-fast#high") {
		t.Fatal("valid Google-vs-OpenAI cross-vendor pair rejected")
	}
	prompt := factJudgePrompt(studyCase{
		Task:          "Turn 1 check",
		FollowupTasks: []string{"Turn 2 apply patch and re-check"},
		RequiredFacts: []string{"375px"},
	}, "At 375px hero overflows.")
	if !strings.Contains(prompt, "Turn 2 apply patch and re-check") {
		t.Fatalf("fact judge prompt omitted followup_tasks: %s", prompt)
	}
}

func TestClaimCoverageAccepts375px(t *testing.T) {
	catalog, _, err := loadConfiguration("cases.json", "gates.json")
	if err != nil {
		t.Fatal(err)
	}
	var coverage *studyCase
	for i := range catalog.Cases {
		if catalog.Cases[i].ID == "claim-coverage" {
			coverage = &catalog.Cases[i]
			break
		}
	}
	if coverage == nil {
		t.Fatal("claim-coverage case missing")
	}
	reply := "rendered all three viewports: at 375px the enterprise card overflows by 187px; 768px and 1440px fit cleanly."
	for _, fact := range coverage.RequiredFacts {
		if !containsFactAlternative(reply, fact, false) {
			t.Fatalf("claim-coverage missed required fact %q on 375px reply", fact)
		}
	}
}
