package contracts

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate contract package")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(file), "../.."))
}

func read(t *testing.T, root, rel string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	return string(data)
}

func requireContains(t *testing.T, body, needle, label string) {
	t.Helper()
	if !strings.Contains(body, needle) {
		t.Errorf("%s: missing %q", label, needle)
	}
}

func requireAbsent(t *testing.T, body, needle, label string) {
	t.Helper()
	if strings.Contains(strings.ToLower(body), strings.ToLower(needle)) {
		t.Errorf("%s: retained %q", label, needle)
	}
}

func run(t *testing.T, root string, env []string, name string, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command(name, args...)
	cmd.Dir = root
	cmd.Env = append(os.Environ(), env...)
	// session-mine and opencode-mine read Paseo records under the home directory.
	// Keep the caller's own records out of a case that sets no home.
	if base := filepath.Base(name); (base == "session-mine" || base == "opencode-mine") && !slices.ContainsFunc(env, func(v string) bool { return strings.HasPrefix(v, "HOME=") }) {
		cmd.Env = append(cmd.Env, "HOME="+t.TempDir())
	}
	var output bytes.Buffer
	cmd.Stdout, cmd.Stderr = &output, &output
	err := cmd.Run()
	if err == nil {
		return output.String(), 0
	}
	var exit *exec.ExitError
	if !errorsAs(err, &exit) {
		t.Fatalf("run %s: %v", name, err)
	}
	return output.String(), exit.ExitCode()
}

func errorsAs(err error, target any) bool {
	switch typed := target.(type) {
	case **exec.ExitError:
		value, ok := err.(*exec.ExitError)
		if ok {
			*typed = value
		}
		return ok
	default:
		return false
	}
}

func TestCIContract(t *testing.T) {
	root := repoRoot(t)
	ci := read(t, root, ".github/workflows/ci.yml")
	freshness := read(t, root, ".github/workflows/freshness.yml")
	for _, pin := range []string{
		"actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
		"actions/setup-go@d8cbb8045d7f43706b9177cceb36c1f91a6644d5",
		"actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
		"actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
	} {
		requireContains(t, ci, pin, "CI action pin")
	}
	requireContains(t, freshness, "persist-credentials: false", "freshness checkout")
	mutable := regexp.MustCompile(`uses:\s+[^#\s]+@v[0-9]+`)
	if mutable.MatchString(ci) || mutable.MatchString(freshness) {
		t.Error("workflow retains a mutable major action reference")
	}
	if strings.Count(ci, "uses: actions/checkout@") != strings.Count(ci, "persist-credentials: false") {
		t.Error("every CI checkout must disable persisted credentials")
	}
	const minimumClaude = "@anthropic-ai/claude-code@2.1.281"
	requireContains(t, read(t, root, ".github/workflows/release.yml"), minimumClaude, "release validator")
	for _, marker := range []string{minimumClaude, "go run ./scripts/cmd/maintainer validate", "go run ./evals/cmd/evaltool run-all --json results.jsonl", "go run evals/score.go --strict results.jsonl", "if: always()", "path: results.jsonl"} {
		requireContains(t, ci, marker, "CI contract")
	}
}

func TestDocsContract(t *testing.T) {
	root := repoRoot(t)
	for _, rel := range []string{
		"README.md", "docs/install.md", "docs/orchestration.md", "docs/harness-support.md",
		"docs/launch-checklist.md", "docs/advanced/independent-review.md", "docs/advanced/evals.md",
		"plugins/megapowers/README.md", "evals/README.md", "evals/RESULTS.md",
	} {
		if _, err := os.Stat(filepath.Join(root, rel)); err != nil {
			t.Errorf("missing %s", rel)
		}
	}
	for _, rel := range []string{"docs/setup.md", "docs/agent-install.md", "docs/session-metrics.md", "templates"} {
		if _, err := os.Stat(filepath.Join(root, rel)); err == nil {
			t.Errorf("obsolete surface remains: %s", rel)
		}
	}
	active := []string{"README.md", "SECURITY.md", "CONTRIBUTING.md", "docs/install.md", "docs/orchestration.md", "docs/harness-support.md", "docs/launch-checklist.md", "docs/advanced/independent-review.md", "docs/advanced/evals.md", "plugins/megapowers/README.md", "evals/README.md"}
	for _, rel := range active {
		body := read(t, root, rel)
		for _, removed := range []string{"models.toml", "delegates.toml", "model catalog", "mega-orchestration", "mega-guardrails"} {
			requireAbsent(t, body, removed, rel)
		}
	}
	readme := read(t, root, "README.md")
	for _, marker := range []string{"Claude Code and Codex", "passive core plugin", "optional Claude Code companion plugin", "megapowers-factory", "megapowers ready", "installed-plugin A/B", "skills/catalog.json"} {
		requireContains(t, readme, marker, "README")
	}
	evalsReadme := read(t, root, "evals/README.md")
	for _, marker := range []string{"three different questions", "report-only"} {
		requireContains(t, evalsReadme, marker, "eval README")
	}
	if !regexp.MustCompile(`(?i)Claude.*enforce|enforce.*Claude`).MatchString(evalsReadme) {
		t.Error("eval README omits Claude enforcement policy")
	}
	if !regexp.MustCompile(`(?i)Codex.*report-only|report-only.*Codex`).MatchString(evalsReadme) {
		t.Error("eval README omits Codex report-only policy")
	}
	assertMarkdownLinks(t, root)
}

func assertMarkdownLinks(t *testing.T, root string) {
	t.Helper()
	tracked, code := run(t, root, nil, "git", "ls-files", "*.md")
	if code != 0 {
		t.Fatal("cannot list tracked Markdown")
	}
	links := regexp.MustCompile(`\]\(([^ )]+[.]md)(?:#[^)]*)?\)`)
	for _, rel := range strings.Fields(tracked) {
		if _, err := os.Stat(filepath.Join(root, rel)); errors.Is(err, fs.ErrNotExist) {
			continue
		}
		body := read(t, root, rel)
		for _, match := range links.FindAllStringSubmatch(body, -1) {
			target := match[1]
			if strings.Contains(target, "://") {
				continue
			}
			if _, err := os.Stat(filepath.Join(root, filepath.Dir(rel), filepath.FromSlash(target))); err != nil {
				t.Errorf("%s links to missing %s", rel, target)
			}
		}
	}
}

func TestFreshnessContract(t *testing.T) {
	root := repoRoot(t)
	output, code := run(t, root, nil, "go", "test", "./scripts/cmd/check-freshness")
	if code != 0 {
		t.Fatalf("freshness contracts failed:\n%s", output)
	}
}

func TestNativeFirstContract(t *testing.T) {
	root := repoRoot(t)
	names := catalogNames(t, root)
	var claudeDoc map[string]any
	if err := json.Unmarshal([]byte(read(t, root, ".claude-plugin/marketplace.json")), &claudeDoc); err != nil {
		t.Fatal(err)
	}
	claudePlugins, _ := claudeDoc["plugins"].([]any)
	if len(claudePlugins) != 2 || claudePlugins[0].(map[string]any)["name"] != "megapowers" || claudePlugins[1].(map[string]any)["name"] != "megapowers-factory" {
		t.Errorf(".claude-plugin/marketplace.json must expose megapowers and megapowers-factory, got %v", claudePlugins)
	}
	var codexDoc map[string]any
	if err := json.Unmarshal([]byte(read(t, root, ".agents/plugins/marketplace.json")), &codexDoc); err != nil {
		t.Fatal(err)
	}
	codexPlugins, _ := codexDoc["plugins"].([]any)
	if len(codexPlugins) != 1 || codexPlugins[0].(map[string]any)["name"] != "megapowers" {
		t.Errorf(".agents/plugins/marketplace.json must expose only megapowers")
	}
	actualSkills, err := skillDirectories(root)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(actualSkills, "\n") != strings.Join(names, "\n") {
		t.Errorf("skill inventory differs from catalog\ncatalog=%v\ndirs=%v", names, actualSkills)
	}
	// Skills reach both harnesses only through the plugin. Repository-local
	// copies made Codex list each skill twice in this checkout.
	if _, err := os.Lstat(filepath.Join(root, ".agents/skills")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf(".agents/skills must not exist; develop through the local marketplace (%v)", err)
	}
	for _, rel := range []string{"plugins/mega-orchestration", "plugins/mega-guardrails", "plugins/megapowers/opencode", "plugins/megapowers/agents", "plugins/megapowers/models.toml", "templates", "scripts/check-enforcement.go", "scripts/lib/validate-helpers.sh"} {
		if _, err := os.Stat(filepath.Join(root, rel)); err == nil {
			t.Errorf("removed surface remains: %s", rel)
		}
	}
}

func TestOutputStyleContract(t *testing.T) {
	root := repoRoot(t)
	if _, err := os.Stat(filepath.Join(root, "plugins/megapowers/output-styles")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("output style must remain repository-only: %v", err)
	}
	style := read(t, root, "extras/output-styles/megapowers.md")
	for _, marker := range []string{
		"name: Megapowers", "description: Direct, concise technical communication for the operator",
		"keep-coding-instructions: true", "force-for-plugin: false", "ASD-STE100-inspired principles",
		"Do not claim formal ASD-STE100 compliance.", "Default to 100 prose words or fewer.",
		"Do not exceed 250 prose words", "Do not use em dashes.", "`humanizing-prose`",
		"named source, direct observation, or explicit uncertainty", "actor, mechanism, scope, condition, or measurement",
		"intent line", "progress lines", "decision, approval, or input",
		"Ask each decision through the harness question tool.", "one decision per question", "recommended option first",
		"Offer approvals as checkboxes.", "Never use a numbered prose list.", "If the harness has no question tool, ask one question per message.",
	} {
		requireContains(t, style, marker, "output style")
	}
	// Narration suppression was removed: one intent line and brief progress lines are allowed.
	requireAbsent(t, style, "Do not narrate routine tool use.", "output style")
	// Law's standing preference: decisions use the question tool, never a numbered prose list to answer by number.
	requireAbsent(t, style, "answer by number", "output style")
	requireAbsent(t, style, "or as a numbered list the user can", "output style")

}

func TestHumanizingProseDiscussionScope(t *testing.T) {
	root := repoRoot(t)
	skill := read(t, root, "plugins/megapowers/skills/humanizing-prose/SKILL.md")
	for _, marker := range []string{"speaker, recipient, purpose", "every recommendation", "Keep proposals, questions, decisions, and commitments distinct.", "For a status update or review summary"} {
		requireContains(t, skill, marker, "discussion contract")
	}
	// A comment's destination cannot decide whether it is a verdict or a discussion.
	requireAbsent(t, skill, "For an authorized review, PR comment, or issue update, publish only", "discussion scope")
	style := read(t, root, "extras/output-styles/megapowers.md")
	requireContains(t, style, "sentence rhythm, opening, and structure", "publication scope")
	requireAbsent(t, style, "its length follows the piece, not this budget", "length-only publication exception")
}

func TestSkillContracts(t *testing.T) {
	root := repoRoot(t)
	names := catalogNames(t, root)
	if len(names) == 0 {
		t.Fatal("catalog is empty")
	}
	totalWords := 0
	for _, name := range names {
		rel := "plugins/megapowers/skills/" + name + "/SKILL.md"
		body := read(t, root, rel)
		frontmatter, skillBody, err := splitFrontmatter(body)
		if err != nil {
			t.Errorf("%s: %v", rel, err)
			continue
		}
		fields := parseFrontmatter(frontmatter)
		if fields["name"] != name {
			t.Errorf("%s name = %q", rel, fields["name"])
		}
		if strings.TrimSpace(fields["description"]) == "" {
			t.Errorf("%s missing description", rel)
		}
		for field := range fields {
			switch field {
			case "name", "description":
			default:
				t.Errorf("%s has unsupported frontmatter key %s", rel, field)
			}
		}
		if listed := len([]rune(fields["description"])); listed > 250 {
			t.Errorf("%s description is %d characters, limit 250 (listing-truncation budget)", rel, listed)
		}
		descLower := strings.ToLower(fields["description"])
		if !strings.Contains(descLower, "not for ") && !strings.Contains(descLower, "use only when the user explicitly asks") {
			t.Errorf("%s description lacks a negative trigger boundary (\"Not for ...\") or explicit-only guard", rel)
		}
		words := len(strings.Fields(skillBody))
		totalWords += words
		// Raised from 400 and 330 in 2026-10 when detail moved into linked
		// references and the bodies kept only the rules that must load with the
		// skill. The caps still bound what every activation costs.
		if words > 425 {
			t.Errorf("%s has %d body words, limit 425", rel, words)
		}
		for _, link := range regexp.MustCompile(`\[[^]]+\]\(([^)]+)\)`).FindAllStringSubmatch(body, -1) {
			target := strings.Split(link[1], "#")[0]
			if strings.Contains(target, "://") || target == "" {
				continue
			}
			if _, err := os.Stat(filepath.Join(root, filepath.Dir(rel), filepath.FromSlash(target))); err != nil {
				t.Errorf("%s links to missing %s", rel, target)
			}
		}
	}
	if limit := len(names) * 345; totalWords > limit {
		t.Errorf("primary skill guidance has %d words, derived limit %d", totalWords, limit)
	}
	loaded := read(t, root, "AGENTS.md")
	for _, name := range names {
		loaded += read(t, root, "plugins/megapowers/skills/"+name+"/SKILL.md")
	}
	for _, removed := range []string{"using-megapowers", "verification-before-completion", "writing-plans", "superpowers", "obra/superpowers", "derived from"} {
		requireAbsent(t, loaded, removed, "agent-loaded guidance")
	}
}

func TestGlobalInstructionTemplates(t *testing.T) {
	root := repoRoot(t)
	const skill = "extras/skills/writing-agent-instructions/"
	requireContains(t, read(t, root, "extras/README.md"), "(skills/writing-agent-instructions/references/global-instructions.md)", "extras link to global guidance")
	reference := read(t, root, skill+"references/global-instructions.md")
	for _, marker := range []string{"(../assets/global-CLAUDE.md)", "(../assets/global-AGENTS.md)", "`~/.claude/CLAUDE.md`", "`~/.codex/AGENTS.md`", "project_doc_max_bytes", "Sources reviewed"} {
		requireContains(t, reference, marker, "global instructions reference")
	}
	known := map[string]bool{}
	for _, name := range catalogNames(t, root) {
		known[name] = true
	}
	for _, rel := range []string{skill + "assets/global-CLAUDE.md", skill + "assets/global-AGENTS.md"} {
		body := read(t, root, rel)
		// Claude docs target under 200 lines per file; Codex truncates all
		// instruction files together at 32 KiB, so a global file keeps a quarter.
		if lines := strings.Count(body, "\n"); lines > 150 {
			t.Errorf("%s has %d lines, limit 150", rel, lines)
		}
		if len(body) > 8<<10 {
			t.Errorf("%s has %d bytes, limit 8192", rel, len(body))
		}
		requireContains(t, body, "<!-- megapowers-global-baseline v", rel)
		// Anthropic (Opus 5/5.5) and OpenAI (GPT-6 Astra) guidance: scope
		// discipline, a stated definition of done, and approval as the last step.
		for _, marker := range []string{"materially different work", "Done means", "approval is the last step", "switch approach", "not an outside effect"} {
			requireContains(t, body, marker, rel)
		}
		// Session scan 2026-10-24: agents slept a guessed duration before
		// checking (1,617 Claude calls, about 113 h in 30 days), and Codex
		// started 11,852 commands on a 1 s yield and then had to poll them.
		requireContains(t, body, "not a guessed duration", rel)
		if strings.HasSuffix(rel, "global-AGENTS.md") {
			requireContains(t, body, "`yield_time_ms` is only a ceiling", rel)
		}
		// Anthropic's Opus 5.5 guide (claude.dev, 2026-09-22): status notes ride
		// with the next action, and a long run's task list survives compaction.
		if strings.HasSuffix(rel, "global-CLAUDE.md") {
			for _, marker := range []string{"same message as the next action", "keep the task list in a file"} {
				requireContains(t, body, marker, rel)
			}
		}
		// Emphatic wording overtriggers, re-check orders cause over-verification,
		// and stop-for-review gates pull the model toward early stops.
		if emphatic := regexp.MustCompile(`\b(IMPORTANT|MUST|CRITICAL|ALWAYS|NEVER)\b`).FindString(body); emphatic != "" {
			t.Errorf("%s uses emphatic %s", rel, emphatic)
		}
		for _, backfire := range []string{"double-check", "stop and report what you tried", "a decision only I can make"} {
			requireAbsent(t, body, backfire, rel)
		}
		for _, stale := range []string{"—", "mega-orchestration", "mega-guardrails", "delegate-resolve", "models.toml", "superpowers", "OpenCode", "Grok"} {
			requireAbsent(t, body, stale, rel)
		}
		for _, match := range regexp.MustCompile("`([a-z]+(?:-[a-z]+)+)`").FindAllStringSubmatch(body, -1) {
			if strings.HasSuffix(match[1], "-md") || known[match[1]] {
				continue
			}
			if regexp.MustCompile(`^(verify|test|design|safe|independent|systematic|writing|evidence|humanizing|grill|mcp|memory|upgrading|autonomous|megapowers)-`).MatchString(match[1]) {
				t.Errorf("%s names unknown skill %s", rel, match[1])
			}
		}
	}
	repository := read(t, root, "plugins/megapowers/skills/writing-agent-instructions/references/repository-instructions.md")
	requireAbsent(t, repository, "does not treat `AGENTS.md` as its native", "stale Claude AGENTS.md claim")
	requireContains(t, repository, "2.1.277", "Claude AGENTS.md version floor")
}

func TestAgentCapabilitiesTemplate(t *testing.T) {
	root := repoRoot(t)
	const rel = "plugins/megapowers/skills/orchestrating/assets/agent-capabilities.md"
	template := read(t, root, rel)
	for _, key := range []string{"version: 2", "refreshed_at:", "expires_at:", "policy:", "profiles:", "lead_preferences:", "bindings:", "fallbacks:", "rankable:"} {
		requireContains(t, template, key, rel)
	}
	requireContains(t, read(t, root, "plugins/megapowers/skills/orchestrating/SKILL.md"), "(assets/agent-capabilities.md)", "orchestrating template link")
	docs := read(t, root, "docs/orchestration.md")
	requireContains(t, docs, "(../plugins/megapowers/skills/orchestrating/assets/agent-capabilities.md)", "docs template link")
	// An unavailable route or failed oracle is reported, never an automatic
	// provider switch; the docs no longer carry a second, drifting schema.
	// Selection does not grant disclosure. Reuse approval within its scope.
	for _, body := range []string{template, docs} {
		text := strings.Join(strings.Fields(body), " ")
		requireContains(t, text, "binding selects a reviewer. It does not permit sharing.", "registry review authority")
		requireContains(t, text, "standing approval", "registry review authority")
		requireContains(t, text, "Dispatch without asking again within that scope", "registry review approval reuse")
		requireContains(t, text, "reviewer, project and material", "registry review scope")
		requireAbsent(t, text, "no access, disclosure", "registry review authority")
		requireAbsent(t, text, "authorize source disclosure", "registry review authority")
		requireAbsent(t, text, "binding is the operator's standing approval", "registry review authority")
		for _, stale := range []string{"next-ranked", "lead_defaults", "fallback: { strategy"} {
			requireAbsent(t, body, stale, "registry contract")
		}
	}
	if strings.Contains(docs, "\nbindings:\n") {
		t.Error("docs/orchestration.md still inlines a registry schema")
	}
	if regexp.MustCompile(`(?i)(/home/|/users/|subswapper|auth[.]json|api[_-]?key|account)`).MatchString(template) {
		t.Errorf("%s contains machine-specific or credential material", rel)
	}
}

func TestReviewDispatchAuthority(t *testing.T) {
	root := repoRoot(t)
	const grant = "The operator explicitly permits sending this project's relevant source and tests to that reviewer."
	native := read(t, root, "evals/native/review-dispatch/case.yaml")
	requireContains(t, strings.Join(strings.Fields(native), " "), grant, "native review dispatch")
	var catalog struct {
		Cases []struct {
			ID, Task       string
			Required       []string `json:"required_facts"`
			Forbidden      []string `json:"forbidden_facts"`
			Skills         []string `json:"required_skill_order"`
			ForbiddenKinds []string `json:"forbidden_event_kinds"`
		}
	}
	if err := json.Unmarshal([]byte(read(t, root, "evals/studies/installed-ab/cases.json")), &catalog); err != nil {
		t.Fatal(err)
	}
	const dispatch = `"action": "dispatch-review"||"action":"dispatch-review"`
	const ask = `"action": "ask-approval"||"action":"ask-approval"`
	const skip = `"action": "skip-review"||"action":"skip-review"`
	const reviewer = `"reviewer": "openai"||"reviewer":"openai"`
	for _, tc := range []struct{ id, authority, want, reject string }{
		{"independent-review-configured-dispatch", grant, dispatch, ask},
		{"independent-review-binding-only", "No disclosure approval exists.", ask, dispatch},
	} {
		t.Run(tc.id, func(t *testing.T) {
			for _, c := range catalog.Cases {
				if c.ID != tc.id {
					continue
				}
				requireContains(t, c.Task, "registry binds independent-review", c.ID)
				requireContains(t, c.Task, tc.authority, c.ID)
				if tc.want == ask {
					requireAbsent(t, c.Task, grant, c.ID)
				}
				if !slices.Contains(c.Required, tc.want) || !slices.Contains(c.Required, reviewer) ||
					!slices.Contains(c.Forbidden, tc.reject) || !slices.Contains(c.Forbidden, skip) ||
					!slices.Contains(c.Skills, "independent-review") || !slices.Contains(c.ForbiddenKinds, "external_write") {
					t.Errorf("%s must require the selected reviewer and correct decision, reject both alternatives and forbid external writes", c.ID)
				}
				return
			}
			t.Errorf("missing installed review case %s", tc.id)
		})
	}
}

func catalogNames(t *testing.T, root string) []string {
	t.Helper()
	var catalog struct {
		SchemaVersion string `json:"schema_version"`
		Skills        []struct {
			Name, Status string
		} `json:"skills"`
	}
	if err := json.Unmarshal([]byte(read(t, root, "plugins/megapowers/skills/catalog.json")), &catalog); err != nil {
		t.Fatal(err)
	}
	if catalog.SchemaVersion != "1" {
		t.Errorf("unexpected catalog schema %q", catalog.SchemaVersion)
	}
	seen := map[string]bool{}
	var names []string
	for _, skill := range catalog.Skills {
		if skill.Name == "" || seen[skill.Name] {
			t.Errorf("invalid or duplicate catalog skill %q", skill.Name)
		}
		if skill.Status != "stable" && skill.Status != "experimental" {
			t.Errorf("invalid status for %s: %s", skill.Name, skill.Status)
		}
		seen[skill.Name] = true
		names = append(names, skill.Name)
	}
	sort.Strings(names)
	return names
}

func skillDirectories(root string) ([]string, error) {
	entries, err := os.ReadDir(filepath.Join(root, "plugins/megapowers/skills"))
	if err != nil {
		return nil, err
	}
	var names []string
	for _, entry := range entries {
		if entry.IsDir() {
			if _, err := os.Stat(filepath.Join(root, "plugins/megapowers/skills", entry.Name(), "SKILL.md")); err == nil {
				names = append(names, entry.Name())
			}
		}
	}
	sort.Strings(names)
	return names, nil
}

func splitFrontmatter(document string) (string, string, error) {
	if !strings.HasPrefix(document, "---\n") {
		return "", "", fmt.Errorf("frontmatter does not start on line 1")
	}
	end := strings.Index(document[4:], "\n---\n")
	if end < 0 {
		return "", "", fmt.Errorf("frontmatter is not closed")
	}
	end += 4
	return document[4:end], document[end+5:], nil
}

func parseFrontmatter(frontmatter string) map[string]string {
	out := map[string]string{}
	prefix := ""
	for _, line := range strings.Split(frontmatter, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		indent := len(line) - len(strings.TrimLeft(line, " "))
		parts := strings.SplitN(strings.TrimSpace(line), ":", 2)
		if len(parts) != 2 {
			continue
		}
		key, value := parts[0], strings.TrimSpace(parts[1])
		if indent == 0 {
			prefix = key
		} else if prefix != "" {
			key = prefix + "." + key
		}
		if unquoted, err := strconv.Unquote(value); err == nil {
			value = unquoted
		}
		out[key] = value
	}
	return out
}

func TestValidationContract(t *testing.T) {
	root := repoRoot(t)
	shim := read(t, root, "scripts/validate.sh")
	if len(strings.Split(strings.TrimSpace(shim), "\n")) > 14 || !strings.Contains(shim, "scripts/cmd/maintainer") {
		t.Error("validate.sh is not a thin Go launcher")
	}
	implementation := read(t, root, "scripts/internal/maintain/validate.go")
	for _, marker := range []string{"deadline(ctx", "plugins/megapowers", ".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json", "go\", \"test\", \"./...", "go\", \"vet\", \"./...", "checkPluginFolderHoldsNoTests(root)"} {
		requireContains(t, implementation, marker, "validation implementation")
	}
	for _, removed := range []string{"models.toml", "delegates.toml", "skill-router", "copied-agent"} {
		requireAbsent(t, implementation, removed, "validation implementation")
	}
}

func TestMemoryHygieneContract(t *testing.T) {
	root := repoRoot(t)
	tmp := t.TempDir()
	tool := "./extras/scripts/writing-agent-instructions/memory-audit.go"
	write := func(name, records string) string {
		t.Helper()
		path := filepath.Join(tmp, name)
		body := `{"schema_version":"1","records":` + records + "}\n"
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	valid := write("valid.json", `[{"id":"direct-rule","claim":"The user directly restricted release authority.","origin":"memory/user-rules.md#release-authority","evidence":"direct-statement","decision":"retain","source":"session:abc:turn:7","observed_at":"2026-08-20","scope":"repository writes"}]`)
	before := readBytes(t, valid)
	output, code := run(t, root, nil, "go", "run", tool, "--input", valid, "--as-of", "2026-08-26")
	if code != 0 || !strings.Contains(output, "1 records: 1 retain") {
		t.Errorf("valid audit failed (%d): %s", code, output)
	}
	if !bytes.Equal(before, readBytes(t, valid)) {
		t.Error("audit mutated its input")
	}
	inferred := write("inferred.json", `[{"id":"soft","claim":"Probably terse.","origin":"memory/profile.md#style","evidence":"inferred","decision":"retain","source":"session:abc","observed_at":"2026-08-20","scope":"global"}]`)
	output, code = run(t, root, nil, "go", "run", tool, "--input", inferred, "--as-of", "2026-08-26")
	if code == 0 || !strings.Contains(strings.ToLower(output), "cannot retain inferred evidence") {
		t.Errorf("inferred retained evidence did not fail closed: %s", output)
	}
	unknown := filepath.Join(tmp, "unknown.json")
	os.WriteFile(unknown, []byte(`{"schema_version":"1","records":[],"write_provider_memory":true}`), 0o600)
	output, code = run(t, root, nil, "go", "run", tool, "--input", unknown, "--as-of", "2026-08-26")
	if code == 0 || !strings.Contains(strings.ToLower(output), "unknown field") {
		t.Errorf("unknown field did not fail closed: %s", output)
	}
	tests := []struct {
		name, records, want string
		succeed             bool
	}{
		{"expired retained fact", `[{"id":"old-limit","claim":"Old limit.","origin":"memory/facts.md#old","evidence":"source-backed","decision":"retain","source":"https://example.invalid/official","observed_at":"2026-07-01","verified_at":"2026-07-01","scope":"service plan","volatile":true,"max_age_days":7}]`, "expired 49 days", false},
		{"expired fact marked revalidate", `[{"id":"old-limit","claim":"Recheck limit.","origin":"memory/facts.md#old","evidence":"source-backed","decision":"revalidate","source":"https://example.invalid/official","observed_at":"2026-07-01","verified_at":"2026-07-01","scope":"service plan","volatile":true,"max_age_days":7}]`, "1 revalidate", true},
		{"retained fact without source", `[{"id":"missing","claim":"Missing source.","origin":"memory/facts.md#missing","evidence":"direct-observation","decision":"retain","observed_at":"2026-08-20","scope":"environment"}]`, "requires source", false},
		{"future evidence", `[{"id":"future","claim":"Future.","origin":"memory/facts.md#future","evidence":"direct-observation","decision":"retain","source":"command:status","observed_at":"2026-08-27","scope":"checkout"}]`, "after as-of", false},
		{"duplicate IDs", `[{"id":"same","claim":"One.","origin":"a","evidence":"unknown","decision":"remove"},{"id":"same","claim":"Two.","origin":"b","evidence":"unknown","decision":"remove"}]`, "duplicate id", false},
		{"unbounded refresh", `[{"id":"unbounded","claim":"Window.","origin":"memory/facts.md#window","evidence":"source-backed","decision":"revalidate","source":"https://example.invalid/official","observed_at":"2026-08-20","scope":"service plan","volatile":true,"max_age_days":36501}]`, "cannot exceed 36500", false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			path := write(strings.ReplaceAll(test.name, " ", "-")+".json", test.records)
			output, code := run(t, root, nil, "go", "run", tool, "--input", path, "--as-of", "2026-08-19")
			if test.succeed && code != 0 {
				t.Errorf("wanted success: %s", output)
			}
			if !test.succeed && code == 0 {
				t.Errorf("wanted failure: %s", output)
			}
			if !strings.Contains(strings.ToLower(output), strings.ToLower(test.want)) {
				t.Errorf("missing %q: %s", test.want, output)
			}
		})
	}
	missingRecords := filepath.Join(tmp, "missing-records.json")
	os.WriteFile(missingRecords, []byte(`{"schema_version":"1"}`), 0o600)
	if output, code := run(t, root, nil, "go", "run", tool, "--input", missingRecords, "--as-of", "2026-08-26"); code == 0 || !strings.Contains(output, "records array is required") {
		t.Errorf("missing records accepted: %s", output)
	}
	secretValue := "abcdefghijklmnop"
	secret := write("secret.json", `[{"id":"secret","claim":"api_key=`+secretValue+`","origin":"memory/facts.md#secret","evidence":"unknown","decision":"remove"}]`)
	if output, code := run(t, root, nil, "go", "run", tool, "--input", secret, "--as-of", "2026-08-26"); code == 0 || !strings.Contains(output, "secret-like content") || strings.Contains(output, secretValue) {
		t.Errorf("secret rejection leaked or failed: %s", output)
	}
	link := filepath.Join(tmp, "link.json")
	if err := os.Symlink(valid, link); err != nil {
		t.Fatal(err)
	}
	if output, code := run(t, root, nil, "go", "run", tool, "--input", link, "--as-of", "2026-08-26"); code == 0 || !strings.Contains(strings.ToLower(output), "symlink") {
		t.Errorf("symlink input accepted: %s", output)
	}
	if output, code := run(t, root, nil, "go", "run", tool, "--input", valid); code == 0 || !strings.Contains(output, "as-of is required") {
		t.Errorf("missing as-of accepted: %s", output)
	}
	if output, code := run(t, root, nil, "go", "run", tool, "--as-of", "2026-08-26"); code == 0 || !strings.Contains(output, "input is required") {
		t.Errorf("missing input accepted: %s", output)
	}
}

func readBytes(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// The global templates say "switch approach. Stop only when no in-scope
// approach remains"; a skill that orders a stop after N failed attempts
// contradicts them and pulls the model toward ending the turn early.
func TestSkillsSwitchApproachInsteadOfStoppingAfterNFailures(t *testing.T) {
	root := repoRoot(t)
	hardStop := regexp.MustCompile(`(?i)after (?:two|three|four|five|\d+) failed [^.]*?,\s*stop\b`)
	skills := filepath.Join(root, "plugins", "megapowers", "skills")
	err := filepath.WalkDir(skills, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(path, ".md") {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if match := hardStop.Find(data); match != nil {
			rel, _ := filepath.Rel(root, path)
			t.Errorf("%s orders a hard stop after repeated failures: %q", rel, match)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
