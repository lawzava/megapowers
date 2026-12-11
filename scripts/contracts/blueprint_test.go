package contracts

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

type rootBlueprint struct {
	Repo          string                     `json:"repo"`
	SetupCommands [][]string                 `json:"setup_commands"`
	Gates         map[string][]string        `json:"gates"`
	RiskTiers     *rootBlueprintRiskTiers    `json:"risk_tiers"`
	Raw           map[string]json.RawMessage `json:"-"`
}

type rootBlueprintRiskTiers struct {
	Tier0Globs    []string `json:"tier0_mechanical_globs"`
	Tier0MaxLines *int     `json:"tier0_max_changed_lines"`
	Tier2Globs    []string `json:"tier2_deny_zone_globs"`
}

func loadRootBlueprint(t *testing.T) rootBlueprint {
	t.Helper()
	body := read(t, repoRoot(t), "blueprint.json")
	var bp rootBlueprint
	if err := json.Unmarshal([]byte(body), &bp); err != nil {
		t.Fatalf("blueprint.json: %v", err)
	}
	if err := json.Unmarshal([]byte(body), &bp.Raw); err != nil {
		t.Fatalf("blueprint.json object: %v", err)
	}
	return bp
}

func TestBlueprintTopLevelKeysStayCompatible(t *testing.T) {
	bp := loadRootBlueprint(t)
	for _, key := range []string{"repo", "base_branch", "merge_policy", "setup_commands", "gates", "risk_tiers", "max_gate_retries", "max_review_rounds", "plan", "build", "review", "ci_watch"} {
		if _, ok := bp.Raw[key]; !ok {
			t.Errorf("blueprint.json: missing top-level key %q used by ship-ticket", key)
		}
	}
	if len(bp.Gates) == 0 {
		t.Error("blueprint.json: gates is empty")
	}
	for name, argv := range bp.Gates {
		if len(argv) == 0 || argv[0] == "" {
			t.Errorf("blueprint.json: gate %q has no command", name)
		}
	}
	if bp.RiskTiers == nil {
		t.Fatal("blueprint.json: missing risk_tiers")
	}
	if bp.RiskTiers.Tier0MaxLines == nil || *bp.RiskTiers.Tier0MaxLines < 0 {
		t.Error("blueprint.json: tier0_max_changed_lines must be a non-negative number")
	}
}

func TestBlueprintTier0ExcludesTestFiles(t *testing.T) {
	bp := loadRootBlueprint(t)
	if len(bp.RiskTiers.Tier0Globs) == 0 {
		t.Fatal("blueprint.json: tier0_mechanical_globs is empty")
	}
	for _, g := range bp.RiskTiers.Tier0Globs {
		lower := strings.ToLower(g)
		for _, marker := range []string{"_test.", ".test.", ".spec.", "tests/", "__tests__", "test_"} {
			if strings.Contains(lower, marker) {
				t.Errorf("blueprint.json: tier0 glob %q matches test files (%q); test edits can weaken assertions", g, marker)
			}
		}
		if g == "**" || g == "**/*" || g == "*" {
			t.Errorf("blueprint.json: tier0 glob %q matches every file", g)
		}
	}
}

func TestBlueprintTier2CoversSelfAndInstructionFiles(t *testing.T) {
	bp := loadRootBlueprint(t)
	for _, want := range []string{"AGENTS.md", "CLAUDE.md", "blueprint.json", ".archlint.json", ".github/workflows/**", "extras/enforcement/**", "plugins/megapowers/skills/**"} {
		if !slices.Contains(bp.RiskTiers.Tier2Globs, want) {
			t.Errorf("blueprint.json: tier2_deny_zone_globs lacks %q", want)
		}
	}
}

func TestBlueprintSetupCommandsArePortable(t *testing.T) {
	bp := loadRootBlueprint(t)
	if len(bp.SetupCommands) == 0 {
		t.Fatal("blueprint.json: setup_commands is empty")
	}
	for i, argv := range bp.SetupCommands {
		if len(argv) == 0 {
			t.Errorf("setup_commands[%d] is empty", i)
			continue
		}
		if argv[0] == "bwrap" || strings.HasSuffix(argv[0], "/bwrap") {
			t.Errorf("setup_commands[%d] runs bwrap unconditionally; macOS and bwrap-less containers fail setup", i)
		}
		joined := strings.Join(argv, " ")
		if strings.Contains(joined, "bwrap") {
			for _, guard := range []string{"uname -s", "Linux", "command -v bwrap"} {
				if !strings.Contains(joined, guard) {
					t.Errorf("setup_commands[%d] uses bwrap without guard %q: %s", i, guard, joined)
				}
			}
		}
	}
}

func TestBrandMetadata(t *testing.T) {
	root := repoRoot(t)
	var brand map[string]any
	if err := json.Unmarshal([]byte(read(t, root, "extras/brand.json")), &brand); err != nil {
		t.Fatalf("extras/brand.json: %v", err)
	}
	for _, key := range []string{"slug", "display_name", "cli", "enforce_binary", "npm_package", "opencode_package", "companion_plugin", "repo", "homepage"} {
		v, ok := brand[key].(string)
		if !ok || strings.TrimSpace(v) == "" {
			t.Errorf("extras/brand.json: %q must be a non-empty string, got %#v", key, brand[key])
		}
	}
	slug, _ := brand["slug"].(string)
	if slug != strings.ToLower(slug) || strings.ContainsAny(slug, " /") {
		t.Errorf("extras/brand.json: slug %q must be lowercase without spaces or slashes", slug)
	}
	repo, _ := brand["repo"].(string)
	if bp := loadRootBlueprint(t); repo != bp.Repo {
		t.Errorf("extras/brand.json: repo %q differs from blueprint.json repo %q", repo, bp.Repo)
	}
	if home, _ := brand["homepage"].(string); home != "https://github.com/"+repo {
		t.Errorf("extras/brand.json: homepage %q does not match repo %q", home, repo)
	}
}

func TestBlueprintPortableSchema(t *testing.T) {
	var schema map[string]any
	if err := json.Unmarshal([]byte(read(t, repoRoot(t), "extras/blueprint/blueprint.schema.json")), &schema); err != nil {
		t.Fatalf("blueprint.schema.json: %v", err)
	}
	if got := schema["$schema"]; got != "https://json-schema.org/draft/2020-12/schema" {
		t.Errorf("blueprint.schema.json: $schema = %v, want Draft 2020-12", got)
	}
	props, _ := schema["properties"].(map[string]any)
	for _, key := range []string{"merge_policy", "sandbox", "risk_tiers", "review", "gates", "setup_commands"} {
		if _, ok := props[key]; !ok {
			t.Errorf("blueprint.schema.json: missing property %q", key)
		}
	}
	merge, _ := props["merge_policy"].(map[string]any)
	if merge["default"] != "never-auto-merge" {
		t.Errorf("blueprint.schema.json: merge_policy default = %v, want never-auto-merge", merge["default"])
	}
	tiers, _ := props["risk_tiers"].(map[string]any)
	if desc, _ := tiers["description"].(string); !strings.Contains(desc, "Tier 2 > Tier 1 > Tier 0") {
		t.Errorf("blueprint.schema.json: risk_tiers description must state Tier 2 > Tier 1 > Tier 0 precedence")
	}
	tierProps, _ := tiers["properties"].(map[string]any)
	guard, _ := tierProps["bar_guard_all_tiers"].(map[string]any)
	if guard["type"] != "boolean" || guard["default"] != true {
		t.Errorf("blueprint.schema.json: bar_guard_all_tiers must be boolean with default true, got %v", guard)
	}
	review, _ := props["review"].(map[string]any)
	reviewProps, _ := review["properties"].(map[string]any)
	strategy, _ := reviewProps["strategy"].(map[string]any)
	enum, _ := strategy["enum"].([]any)
	if !slices.Contains(enum, any("fresh-context-subagent")) || !slices.Contains(enum, any("cross-vendor-if-available")) {
		t.Errorf("blueprint.schema.json: review.strategy enum = %v", enum)
	}
}
