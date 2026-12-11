package contracts

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// requiredSkillFacts lists short facts each skill body must carry. Facts are
// matched as case-insensitive substrings of whitespace-normalized text so a
// rewrite that keeps the meaning does not break them. They protect behavior
// (a linked reference, a stop rule, a named artifact), not phrasing.
var requiredSkillFacts = map[string][]string{
	"api-and-data-contracts": {
		"error taxonomy", "idempotency", "additive changes", "references/contract-checklist.md",
	},
	"autonomous-run": {
		"already reachable", "blocking watcher", ".git/info/exclude",
		"compaction does not revoke",
		"charter.md", "checkpoint.md", "journal.jsonl", "handoff.md",
		"native goal",
		"announces the next step",
		"two or three",
		"record it as blocked",
		"check briefs against every done criterion",
		"hidden acceptance scenarios with a content manifest",
		"choices made with the journal, riskiest first",
		"blocks nothing",
		"references/pr-babysit.md",
	},
	"close-off": {
		"verify-and-finish", "direct observations", "did not create", "uncommitted work",
		"ask about first", "never archive", "it's ready for archiving.",
		// 2026-11-16 audit: a removed worktree broke a live child session, and
		// an agent workspace was reported closed while it stayed open.
		"uses as its working directory", "cannot establish", "agent workspaces",
		"state back from the harness", "means left, not removed",
		// 2026-12-11: corrections without a project ledger go to a local inbox,
		// not to shared tracked instruction prose.
		"references/correction-inbox.md", "never silently", "never auto-loaded",
	},
	"decision-and-strategy": {
		"two-way door", "one-way door", "reversal cost", "references/decision-memo.md",
	},
	"design-and-plan": {
		"acceptance oracle",
		"requirement id",
		"references/openspec.md",
		"failing test",
		"do not create new directories",
		"references/design-red-flags.md",
		"references/migrations.md",
		"vertical",
		"expand",
		"consumes and produces",
		"one fact",
		"hard to reverse, surprising",
		"unnamed",
	},
	"grill-me": {
		"\"yes\" accepts the recommendation",
	},
	"entropy-garden": {
		"zero live callers", "baseline shrinkage", "references/playbook.md",
	},
	"evidence-research": {
		"git log -s",
		"its own intent",
		"what was searched",
	},
	"humanizing-prose": {
		"their own voice", "without bold labels",
		"separate communication or output style",
		"every recommendation",
	},
	"incident-and-triage": {
		"sev-1", "blast radius", "reversible mitigation", "blameless postmortem", "references/incident-templates.md",
	},
	"independent-review": {
		"another model",
		"native subagents",
		"preferred but optional",
		"claude.md",
		"agents.md",
		"secrets",
		"disclosure scope",
		"authority is",
		"pre-approved",
		"dispatch without asking",
	},
	"mcp-setup": {
		"restart the session",
		"filter values out before the output reaches the transcript",
		"at most once per server",
		"user action",
	},
	"meeting-and-stakeholder-ops": {
		"timeboxed decision items", "single named owner", "read-only", "references/meeting-templates.md",
	},
	"megapowers-doctor": {
		"extras/scripts/megapowers-doctor/doctor.go",
		"doctor",
		"WARN",
		"references/fixes.md",
		"marketplace",
	},
	"orchestrating": {
		"native agents are the default",
		"one to three direct children",
		"one writer",
		"agent-capabilities.md",
		"cannot authorize",
		"references/native-dispatch.md",
		"time budget",
		"check its evidence before using it",
		"prerequisites have passed",
	},
	"repo-readiness": {
		"8 pillars", "a-f grade", "under 100 lines", "references/scorecard.md",
	},
	"safe-effects": {
		"under the user's name", "tools and access this session exposes", "never borrow another tool's saved login", "i allow", "say whether it is authorized",
		"paid batch",
	},
	"security-and-release": {
		"fail closed", "supply chain", "rollback procedure", "references/release-checklist.md",
	},
	"systematic-debugging": {
		"quota",
		"unrelated caller cleanup",
		"same cause",
		"references/performance.md",
		"rank several",
		"revert the edits it motivated",
		"tag temporary instrumentation",
		"redact",
	},
	"test-first-implementation": {
		"low-impact", "mutation landed",
		"production code follows a failing test",
		"references/go.md", "references/python.md", "references/typescript.md",
		"do not add production apis only for tests",
		"side-channel",
		"never from a recomputation",
	},
	"ui-and-visual-build": {
		"existing design system", "one clear primary cta", "accessibility", "references/ui-checklist.md",
	},
	"upgrading-megapowers": {
		"references/channels.md",
		"verified no-op",
		"never install unreleased branch state",
	},
	"verify-and-finish": {
		"verified no-op",
		"verified: <claim>",
		"not verified. remaining: <gap>",
		"what that evidence does not cover",
		"local build cannot prove",
		"never weaken",
		"references/handoff.md",
		"references/verification-driver.md",
		"references/visual-qa.md",
		"rerun relevant checks after a rebase",
		"scope creep",
		"known positive",
	},
	"work-sync": {
		"primary sources",
		"decisions needed",
		"active blockers",
		"verified progress",
		"open commitments",
		"safe-effects",
		"humanizing-prose",
	},
	"writing-agent-instructions": {
		"references/skills.md",
		"references/repository-instructions.md",
		"references/retrospective.md",
		"references/memory-hygiene.md",
	},
}

// forbiddenSkillText lists text that must not return: removed duplicates of
// repository policy, self-authorizing claims, and incident-specific filler.
var forbiddenSkillText = map[string][]string{
	"autonomous-run":             {"Experimental pending"},
	"design-and-plan":            {"OpenSpec CLI"},
	"humanizing-prose":           {"named source, direct observation, or explicit uncertainty"},
	"independent-review":         {"provides context separation", "does not authorize disclosure", "declare and approve again"},
	"mcp-setup":                  {"narrow discovery miss"},
	"orchestrating":              {"explicitly authorizes", "without dispatch is a contract violation"},
	"systematic-debugging":       {"State one evidence-backed hypothesis"},
	"test-first-implementation":  {"skills supply defaults only where the repository is silent"},
	"verify-and-finish":          {"index size cap"},
	"writing-agent-instructions": {"in Go"},
}

// forbiddenEverywhere applies to every shipped skill body and the extras output style.
var forbiddenEverywhere = []string{
	"Write all new helper code",
	"Python or another scripting language",
	"—",
}

func normalized(body string) string {
	return strings.ToLower(strings.Join(strings.Fields(body), " "))
}

// The manual Claude Code output style installs into ~/.claude/output-styles/
// and resolves as "Megapowers" (the old plugin-qualified "megapowers:Megapowers"
// was removed in v0.55.3).
func TestDoctorFixesNameManualStyle(t *testing.T) {
	root := repoRoot(t)
	fixes := read(t, root, "extras/skills/megapowers-doctor/references/fixes.md")
	requireContains(t, fixes, `"outputStyle": "Megapowers"`, "doctor fixes")
}

func TestSkillRequiredFacts(t *testing.T) {
	root := repoRoot(t)
	for _, name := range catalogNames(t, root) {
		t.Run(name, func(t *testing.T) {
			body := read(t, root, "plugins/megapowers/skills/"+name+"/SKILL.md")
			text := normalized(body)
			for _, fact := range requiredSkillFacts[name] {
				if !strings.Contains(text, strings.ToLower(fact)) {
					t.Errorf("missing required fact %q", fact)
				}
			}
			for _, needle := range append(forbiddenSkillText[name], forbiddenEverywhere...) {
				requireAbsent(t, text, needle, "removed guidance")
			}
		})
	}
	style := read(t, root, "extras/output-styles/megapowers.md")
	for _, needle := range forbiddenEverywhere {
		requireAbsent(t, style, needle, "output style")
	}
}

// The correction inbox must stay local, private, bounded, redacted and out of
// prompts, with a human promotion path to a preference or a tested check.
func TestCloseOffCorrectionInbox(t *testing.T) {
	root := repoRoot(t)
	text := normalized(read(t, root, "plugins/megapowers/skills/close-off/references/correction-inbox.md"))
	for _, fact := range []string{
		"git check-ignore", "$xdg_state_home/megapowers/corrections.jsonl",
		"0600", "0700", "append", "30 entries", "30 days", "at most 29 remain",
		"not a symbolic link", "ls-files --error-unmatch", "credentials",
		"one line per mistake class", "[redacted]", "cookies", "oauth callback urls",
		"never auto-loaded", "20 lines", "regression test", "replay",
	} {
		requireContains(t, text, fact, "correction inbox reference")
	}
}

// Claude relies on descriptions; Codex also has native explicit-only policy.
func TestUserInvokedOnlySkills(t *testing.T) {
	root := repoRoot(t)
	for _, name := range []string{"close-off", "grill-me"} {
		skill := read(t, root, "plugins/megapowers/skills/"+name+"/SKILL.md")
		if !regexp.MustCompile(`(?m)^description: "Use only when the user explicitly asks`).MatchString(skill) {
			t.Errorf("%s lacks a leading explicit-user-request description condition", name)
		}
		policy := read(t, root, "plugins/megapowers/skills/"+name+"/agents/openai.yaml")
		if !regexp.MustCompile(`(?m)^policy:\n  allow_implicit_invocation: false$`).MatchString(policy) {
			t.Errorf("%s openai.yaml lacks policy.allow_implicit_invocation: false", name)
		}
	}
}

func TestExperimentalStatusPinned(t *testing.T) {
	root := repoRoot(t)
	var catalog struct {
		Skills []struct{ Name, Status string }
	}
	if err := json.Unmarshal([]byte(read(t, root, "plugins/megapowers/skills/catalog.json")), &catalog); err != nil {
		t.Fatal(err)
	}
	status := map[string]string{}
	for _, skill := range catalog.Skills {
		status[skill.Name] = skill.Status
	}
	// autonomous-run: runtime resume and compaction recovery are unproven.
	for _, name := range []string{"autonomous-run"} {
		if status[name] != "experimental" {
			t.Errorf("%s status = %q, want experimental", name, status[name])
		}
	}
}

func TestWorkflowSkillDiscoveryBoundaries(t *testing.T) {
	root := repoRoot(t)
	tests := []struct {
		name     string
		positive []*regexp.Regexp
		negative []*regexp.Regexp
	}{
		{
			name: "design-and-plan",
			positive: []*regexp.Regexp{
				regexp.MustCompile(`(?i)specif|requirement|trade.?off|multi.?step plan`),
			},
			negative: []*regexp.Regexp{
				regexp.MustCompile(`(?i)(mechanical|single obvious|straightforward).*(edit|change)|settled plan`),
			},
		},
		{
			name: "evidence-research",
			positive: []*regexp.Regexp{
				regexp.MustCompile(`(?i)evidence.*(beyond|outside).*(repository|repo)`),
			},
			negative: []*regexp.Regexp{
				regexp.MustCompile(`(?i)repository.only|code trac|provided (material|document)`),
			},
		},
		{
			name: "verify-and-finish",
			positive: []*regexp.Regexp{
				regexp.MustCompile(`(?i)(claim|verify|completion|completed).*(success|outcome)|hand.?off|commit|deploy`),
			},
			negative: []*regexp.Regexp{
				regexp.MustCompile(`(?i)intermediate|isolated test|naming.*(oracle|command)`),
			},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			document := read(t, root, "plugins/megapowers/skills/"+test.name+"/SKILL.md")
			frontmatter, _, err := splitFrontmatter(document)
			if err != nil {
				t.Fatal(err)
			}
			description := parseFrontmatter(frontmatter)["description"]
			if len(description) > 420 {
				t.Fatalf("description is %d bytes; discovery text should stay discriminating", len(description))
			}
			for _, concept := range append(test.positive, test.negative...) {
				if !concept.MatchString(description) {
					t.Errorf("description misses discovery boundary %s", concept)
				}
			}
		})
	}
}

func TestWritingInstructionRoutesToReferences(t *testing.T) {
	root := repoRoot(t)
	document := read(t, root, "plugins/megapowers/skills/writing-agent-instructions/SKILL.md")
	for _, target := range []string{"references/skills.md", "references/repository-instructions.md"} {
		if !strings.Contains(document, "]("+target+")") {
			t.Errorf("entrypoint does not route to %s", target)
		}
		if _, err := os.Stat(filepath.Join(root, "plugins/megapowers/skills/writing-agent-instructions", target)); err != nil {
			t.Errorf("routed reference %s is unreachable: %v", target, err)
		}
	}
}

func TestNativeFanoutExamplesDispatchThenJoinEveryIdentity(t *testing.T) {
	root := repoRoot(t)
	document := read(t, root, "plugins/megapowers/skills/orchestrating/SKILL.md")
	referenceLink := regexp.MustCompile(`(?i)before dispatch[^.\n]*read\s+\[[^]]+\]\((references/[^)]+)\)`).FindStringSubmatch(document)
	if len(referenceLink) != 2 {
		t.Fatal("orchestrating entrypoint must directly require its native reference before dispatch")
	}
	reference := read(t, root, "plugins/megapowers/skills/orchestrating/"+referenceLink[1])
	for _, harness := range []struct {
		name, call string
	}{
		{"Codex", "spawn_agent"},
		{"Claude Code", "Agent"},
	} {
		t.Run(harness.name, func(t *testing.T) {
			block := harnessExample(t, reference, harness.name)
			lines := nonemptyLines(block)
			if len(lines) < 3 {
				t.Fatalf("example is too short: %q", block)
			}
			assign := regexp.MustCompile(`^([a-z][a-z0-9_]*)\s*=\s*` + regexp.QuoteMeta(harness.call) + `\b`)
			first, second := assign.FindStringSubmatch(lines[0]), assign.FindStringSubmatch(lines[1])
			if len(first) != 2 || len(second) != 2 || first[1] == second[1] {
				t.Fatalf("first two operations must dispatch distinct native identities: %q", lines[:2])
			}
			tail := strings.ToLower(strings.Join(lines[2:], " "))
			for _, identity := range []string{first[1], second[1]} {
				if !regexp.MustCompile(`\b` + regexp.QuoteMeta(identity) + `\b`).MatchString(tail) {
					t.Errorf("example does not join identity %s", identity)
				}
			}
			if !regexp.MustCompile(`\b(wait|join|collect|terminal)\b`).MatchString(tail) {
				t.Error("example does not join dispatched work")
			}
			if !strings.Contains(tail, "lead") {
				t.Error("example omits useful independent lead work after dispatch")
			}
		})
	}
}

func TestOpenSpecReferenceLoadsOnlyWhenDirectoryExists(t *testing.T) {
	root := repoRoot(t)
	reference := normalized(read(t, root, "plugins/megapowers/skills/design-and-plan/references/openspec.md"))
	for _, fact := range []string{"openspec/", "does not establish a repository convention", "do not run or add an openspec cli"} {
		if !strings.Contains(reference, fact) {
			t.Errorf("openspec reference missing %q", fact)
		}
	}
	entry := normalized(read(t, root, "plugins/megapowers/skills/design-and-plan/SKILL.md"))
	if !regexp.MustCompile(`openspec/[^.]*(exists|present)[^.]*references/openspec\.md|references/openspec\.md[^.]*openspec/[^.]*(exists|present)`).MatchString(entry) {
		t.Error("design-and-plan must load the OpenSpec reference only when an openspec/ directory exists")
	}
}

func TestPlanningReconcilesCodeDiscoveriesWithoutMandatoryScaffolding(t *testing.T) {
	entry := normalized(read(t, repoRoot(t), "plugins/megapowers/skills/design-and-plan/SKILL.md"))
	for _, fact := range []string{"when code or tests disprove", "update the affected", "preserve acceptance criteria", "only when the repository uses them"} {
		if !strings.Contains(entry, fact) {
			t.Errorf("planning guidance is missing %q", fact)
		}
	}
}

func TestOrchestrationDocsPreserveDiscretionAndExplicitRequests(t *testing.T) {
	root := repoRoot(t)
	for _, path := range []string{"docs/orchestration.md", "plugins/megapowers/skills/orchestrating/SKILL.md"} {
		body := normalized(read(t, root, path))
		for _, fact := range []string{"coordination value exceeds", "explicit delegation requests"} {
			if !strings.Contains(body, fact) {
				t.Errorf("%s is missing %q", path, fact)
			}
		}
		if strings.Contains(body, "inline is a workflow failure") {
			t.Errorf("%s makes discretionary delegation mandatory", path)
		}
	}
}

func harnessExample(t *testing.T, document, harness string) string {
	t.Helper()
	pattern := regexp.MustCompile(`(?ms)^` + regexp.QuoteMeta(harness) + `:\s*\n` + "```" + `[^\n]*\n(.*?)\n` + "```" + `$`)
	match := pattern.FindStringSubmatch(document)
	if len(match) != 2 {
		t.Fatalf("missing fenced %s native fan-out example", harness)
	}
	return match[1]
}

func nonemptyLines(body string) []string {
	var lines []string
	for _, line := range strings.Split(body, "\n") {
		if line = strings.TrimSpace(line); line != "" {
			lines = append(lines, line)
		}
	}
	return lines
}
