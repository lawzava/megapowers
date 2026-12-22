package blueprint

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func rootTiers() RiskTiers {
	max := 100
	return RiskTiers{
		Tier0Globs:       []string{"docs/**", "**/*.md"},
		Tier0MaxLines:    &max,
		Tier2Globs:       []string{"AGENTS.md", "CLAUDE.md", "blueprint.json", ".archlint.json", ".github/workflows/**", "plugins/**/skills/**", "**/hooks.json"},
		BarGuardAllTiers: nil,
	}
}

func classifyOK(t *testing.T, rt RiskTiers, files []string, lines int) Result {
	t.Helper()
	res, err := Classify(rt, files, lines)
	if err != nil {
		t.Fatalf("Classify(%v, %d): %v", files, lines, err)
	}
	if !res.BarGuard {
		t.Fatalf("Classify(%v): bar guard must be required for every tier, got %+v", files, res)
	}
	return res
}

func TestMatchGlob(t *testing.T) {
	cases := []struct {
		pattern, name string
		want          bool
	}{
		{"**/*.md", "AGENTS.md", true},
		{"**/*.md", "a/b/c.md", true},
		{"**/*.md", "a/b/c.mdx", false},
		{"docs/**", "docs/a/b.txt", true},
		{"docs/**", "docs", false},
		{"docs/**", "src/docs/a.txt", false},
		{"AGENTS.md", "AGENTS.md", true},
		{"AGENTS.md", "sub/AGENTS.md", false},
		{"plugins/**/skills/**", "plugins/megapowers/skills/x/SKILL.md", true},
		{"plugins/**/skills/**", "plugins/skills/x", true},
		{"**/*policy*", "a/merge-policy.json", true},
		{".github/workflows/**", ".github/workflows/ci.yml", true},
		{"**", "anything/at/all", true},
		{"a/*/c", "a/b/c", true},
		{"a/*/c", "a/b/x/c", false},
	}
	for _, c := range cases {
		if got := MatchGlob(c.pattern, c.name); got != c.want {
			t.Errorf("MatchGlob(%q, %q) = %v, want %v", c.pattern, c.name, got, c.want)
		}
	}
}

func TestVerificationScopeContract(t *testing.T) {
	for _, argv := range []string{`["pytest","-k","not slow"]`, `["bash","-c","foo"]`, `["bash","+e","-c","true"]`, `["go","test","-run","TestA|TestB"]`, `["eval","test"]`, `["env","bash","-c","true"]`} {
		bp := Blueprint{Gates: json.RawMessage(`{"unit":` + argv + `}`), VerificationScopes: json.RawMessage(`{"unit":["."]}`)}
		if err := Validate(bp); err == nil || !strings.Contains(err.Error(), "unit") {
			t.Errorf("accepted unsupported gate %s (%v)", argv, err)
		}
	}
	for _, tc := range []struct {
		scopes string
		valid  bool
	}{
		{`{"unit":["src/api","."]}`, true},
		{`{"missing":["."]}`, false},
		{`{"unit":["../app"]}`, false},
		{`{"unit":["/app"]}`, false},
		{`{"unit":["pkg/*"]}`, false},
		{`{"unit":["pkg/{x}"]}`, false},
		{`{"unit":["pkg/ "]}`, false},
		{`{"unit":[]}`, false},
		{`{}`, false},
		{`null`, false},
	} {
		var bp Blueprint
		err := json.Unmarshal([]byte(`{"gates":{"unit":["go","test","./..."]},"verification_scopes":`+tc.scopes+`}`), &bp)
		if err == nil {
			err = Validate(bp)
		}
		if (err == nil) != tc.valid {
			t.Errorf("%s: valid=%t, err=%v", tc.scopes, tc.valid, err)
		}
	}
}

func TestIsTestFile(t *testing.T) {
	yes := []string{"foo_test.go", "pkg/foo_test.go", "a.test.ts", "src/a.test.mjs", "b.spec.js", "test_x.py", "pkg/test_x.py", "tests/x.py", "pkg/tests/unit/x.py", "__tests__/a.js", "src/__tests__/a.js", "Pkg/Foo_Test.go"}
	no := []string{"foo.go", "testing.md", "contest.go", "attest/a.go", "docs/test-plan.md", "latest_x.py"}
	for _, f := range yes {
		if !IsTestFile(f) {
			t.Errorf("IsTestFile(%q) = false, want true", f)
		}
	}
	for _, f := range no {
		if IsTestFile(f) {
			t.Errorf("IsTestFile(%q) = true, want false", f)
		}
	}
}

func TestClassifyPrecedence(t *testing.T) {
	rt := rootTiers()
	cases := []struct {
		name  string
		files []string
		lines int
		want  int
	}{
		{"docs only small", []string{"docs/guide.md", "README.md"}, 10, 0},
		{"AGENTS.md beats **/*.md", []string{"AGENTS.md"}, 1, 2},
		{"CLAUDE.md beats **/*.md", []string{"CLAUDE.md"}, 1, 2},
		{"skill markdown beats **/*.md", []string{"plugins/megapowers/skills/x/SKILL.md"}, 1, 2},
		{"blueprint self edit", []string{"blueprint.json"}, 1, 2},
		{"archlint self edit", []string{".archlint.json"}, 1, 2},
		{"mixed tier0 and tier2", []string{"docs/a.md", "README.md", ".github/workflows/ci.yml"}, 3, 2},
		{"mixed tier0 and tier1", []string{"docs/a.md", "main.go"}, 3, 1},
		{"code only", []string{"main.go"}, 3, 1},
		{"line cap exact", []string{"docs/a.md"}, 100, 0},
		{"line cap overflow", []string{"docs/a.md"}, 101, 1},
		{"go test file forced to tier1", []string{"pkg/foo_test.go"}, 1, 1},
		{"markdown under tests dir forced to tier1", []string{"tests/README.md"}, 1, 1},
		{"js test file forced to tier1", []string{"src/a.test.ts"}, 1, 1},
		{"test file plus tier2", []string{"pkg/foo_test.go", "AGENTS.md"}, 1, 2},
		{"empty diff fails closed", nil, 0, 1},
		{"case folded deny zone", []string{"agents.md"}, 1, 2},
		{"dot slash prefix", []string{"./AGENTS.md"}, 1, 2},
		{"nested hooks.json", []string{"extras/x/hooks.json"}, 1, 2},
		{"literal backslash under workflows", []string{`.github/workflows/..\notes.md`}, 1, 2},
		{"double literal backslash under workflows", []string{`.github/workflows/..\..\notes.md`}, 1, 2},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			res := classifyOK(t, rt, c.files, c.lines)
			if res.Tier != c.want {
				t.Fatalf("tier = %d, want %d (%+v)", res.Tier, c.want, res)
			}
			if len(res.Reasons) == 0 {
				t.Fatalf("no reasons recorded: %+v", res)
			}
		})
	}
}

func TestClassifyFloorDenyZoneWithoutConfig(t *testing.T) {
	// A config that omits agent-instruction files from tier 2 must not make them Tier 0.
	max := 100
	rt := RiskTiers{Tier0Globs: []string{"**/*.md", "**/*.json"}, Tier0MaxLines: &max, Tier2Globs: []string{}}
	for _, f := range []string{"AGENTS.md", "sub/AGENTS.md", "CLAUDE.md", "blueprint.json", ".archlint.json", ".github/workflows/ci.yml"} {
		res := classifyOK(t, rt, []string{f}, 1)
		if res.Tier != 2 {
			t.Errorf("%s: tier = %d, want 2 from built-in floor", f, res.Tier)
		}
	}
}

func TestClassifyDefaults(t *testing.T) {
	res := classifyOK(t, RiskTiers{}, []string{"docs/a.md"}, 100)
	if res.Tier != 0 {
		t.Fatalf("default tier0 globs: tier = %d, want 0", res.Tier)
	}
	res = classifyOK(t, RiskTiers{}, []string{"docs/a.md"}, 101)
	if res.Tier != 1 {
		t.Fatalf("default line cap: tier = %d, want 1", res.Tier)
	}
}

func TestClassifyRejectsBadInput(t *testing.T) {
	rt := rootTiers()
	bad := [][]string{{"/etc/passwd"}, {"../outside.md"}, {"docs/../../x.md"}, {"docs/../AGENTS.md"}, {".github/workflows/../notes.md"}, {""}, {"."}}
	for _, files := range bad {
		if _, err := Classify(rt, files, 1); err == nil {
			t.Errorf("Classify(%q) accepted an invalid path", files)
		}
	}
	if _, err := Classify(rt, []string{"docs/a.md"}, -1); err == nil {
		t.Error("Classify accepted negative changed lines")
	}
	if _, err := Classify(rt, nil, 5); err == nil {
		t.Error("Classify accepted changed lines with no files")
	}
}

func TestValidateRejectsTestGlobsInTier0(t *testing.T) {
	for _, g := range []string{"**/*_test.go", "**/*.test.*", "**/*.spec.*", "**/test_*", "tests/**", "**/__tests__/**", "**", "src/**", "**/*.go"} {
		bp := Blueprint{RiskTiers: RiskTiers{Tier0Globs: []string{"docs/**", g}}}
		err := Validate(bp)
		if err == nil {
			t.Errorf("Validate accepted tier0 glob %q", g)
			continue
		}
		if !strings.Contains(err.Error(), g) {
			t.Errorf("error for %q does not name the glob: %v", g, err)
		}
	}
	if err := Validate(Blueprint{RiskTiers: RiskTiers{Tier0Globs: []string{"docs/**", "**/*.md"}}}); err != nil {
		t.Errorf("Validate rejected safe tier0 globs: %v", err)
	}
}

func TestValidateEnumsAndFields(t *testing.T) {
	f := false
	neg := -1
	bad := []Blueprint{
		{MergePolicy: "auto-merge-everything"},
		{Sandbox: &Sandbox{Preferred: "chroot"}},
		{Sandbox: &Sandbox{Preferred: "bwrap", Fallback: "container"}},
		{Review: &Review{Strategy: "self-review"}},
		{Review: &Review{MaxTurns: &neg}},
		{RiskTiers: RiskTiers{Tier0MaxLines: &neg}},
		{RiskTiers: RiskTiers{BarGuardAllTiers: &f}},
		{RiskTiers: RiskTiers{Tier2Globs: []string{"a/[b"}}},
	}
	for i, bp := range bad {
		if err := Validate(bp); err == nil {
			t.Errorf("case %d: Validate accepted %+v", i, bp)
		}
	}
	tr := true
	turns := 10
	good := Blueprint{
		MergePolicy: "never-auto-merge",
		Sandbox:     &Sandbox{Preferred: "container", Fallback: "worktree"},
		Review:      &Review{Strategy: "fresh-context-subagent", MaxTurns: &turns},
		RiskTiers:   RiskTiers{BarGuardAllTiers: &tr},
	}
	if err := Validate(good); err != nil {
		t.Errorf("Validate rejected good blueprint: %v", err)
	}
}

func repoFile(t *testing.T, rel string) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate test file")
	}
	return filepath.Join(filepath.Dir(file), "..", "..", filepath.FromSlash(rel))
}

func TestRootBlueprintValidatesAndClassifies(t *testing.T) {
	bp, err := LoadBlueprint(repoFile(t, "blueprint.json"))
	if err != nil {
		t.Fatalf("load root blueprint: %v", err)
	}
	if err := Validate(bp); err != nil {
		t.Fatalf("root blueprint invalid: %v", err)
	}
	for _, f := range []string{"AGENTS.md", "CLAUDE.md", "blueprint.json", ".archlint.json", "plugins/megapowers/skills/x/SKILL.md", "extras/enforcement/README.md"} {
		res := classifyOK(t, bp.RiskTiers, []string{f}, 1)
		if res.Tier != 2 {
			t.Errorf("root blueprint: %s tier = %d, want 2", f, res.Tier)
		}
	}
	if res := classifyOK(t, bp.RiskTiers, []string{"scripts/contracts/blueprint_test.go"}, 1); res.Tier < 1 {
		t.Errorf("root blueprint: test file tier = %d, want >= 1", res.Tier)
	}
	if res := classifyOK(t, bp.RiskTiers, []string{"docs/x.md"}, 1); res.Tier != 0 {
		t.Errorf("root blueprint: docs tier = %d, want 0", res.Tier)
	}
}

func TestSchemaDefaultsMatchClassifier(t *testing.T) {
	data, err := os.ReadFile(repoFile(t, "extras/blueprint/blueprint.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	var schema struct {
		Properties struct {
			MergePolicy struct {
				Enum    []string `json:"enum"`
				Default string   `json:"default"`
			} `json:"merge_policy"`
			RiskTiers struct {
				Properties map[string]struct {
					Default json.RawMessage `json:"default"`
				} `json:"properties"`
			} `json:"risk_tiers"`
		} `json:"properties"`
	}
	if err := json.Unmarshal(data, &schema); err != nil {
		t.Fatalf("schema JSON: %v", err)
	}
	if schema.Properties.MergePolicy.Default != DefaultMergePolicy {
		t.Errorf("merge_policy default = %q, want %q", schema.Properties.MergePolicy.Default, DefaultMergePolicy)
	}
	if strings.Join(schema.Properties.MergePolicy.Enum, ",") != strings.Join(MergePolicies, ",") {
		t.Errorf("merge_policy enum = %v, want %v", schema.Properties.MergePolicy.Enum, MergePolicies)
	}
	props := schema.Properties.RiskTiers.Properties
	check := func(key string, want any) {
		t.Helper()
		wantJSON, _ := json.Marshal(want)
		var got bytes.Buffer
		if err := json.Compact(&got, props[key].Default); err != nil {
			t.Errorf("risk_tiers.%s default: %v", key, err)
			return
		}
		if got.String() != string(wantJSON) {
			t.Errorf("risk_tiers.%s default = %s, want %s", key, got.String(), wantJSON)
		}
	}
	check("tier0_mechanical_globs", DefaultTier0Globs)
	check("tier0_max_changed_lines", DefaultTier0MaxLines)
	check("tier2_deny_zone_globs", DefaultTier2Globs)
	check("bar_guard_all_tiers", true)
}

func TestRunCLI(t *testing.T) {
	dir := t.TempDir()
	bpPath := filepath.Join(dir, "blueprint.json")
	if err := os.WriteFile(bpPath, []byte(`{"risk_tiers":{"tier0_mechanical_globs":["docs/**"],"tier0_max_changed_lines":5}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	var out, errOut bytes.Buffer
	code := run([]string{"-blueprint", bpPath, "-lines", "3", "docs/a.md", "AGENTS.md"}, strings.NewReader(""), &out, &errOut)
	if code != 0 {
		t.Fatalf("exit %d: %s", code, errOut.String())
	}
	var res Result
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("output JSON: %v (%s)", err, out.String())
	}
	if res.Tier != 2 || !res.BarGuard {
		t.Fatalf("CLI result = %+v, want tier 2 with bar guard", res)
	}

	out.Reset()
	code = run([]string{"-blueprint", bpPath, "-lines", "1", "-files-from", "-"}, strings.NewReader("docs/a.md\n\ndocs/b.md\n"), &out, &errOut)
	if code != 0 || !strings.Contains(out.String(), `"tier": 0`) {
		t.Fatalf("stdin files: exit %d, out %s, err %s", code, out.String(), errOut.String())
	}

	if err := os.WriteFile(bpPath, []byte(`{"risk_tiers":{"tier0_mechanical_globs":["**/*_test.go"]}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	errOut.Reset()
	if code := run([]string{"-blueprint", bpPath, "-validate"}, strings.NewReader(""), &out, &errOut); code != 1 {
		t.Fatalf("validate bad blueprint: exit %d, want 1", code)
	}
	if !strings.Contains(errOut.String(), "_test.go") {
		t.Fatalf("validate error does not name glob: %s", errOut.String())
	}
	if code := run([]string{"-lines", "x"}, strings.NewReader(""), &out, &errOut); code != 2 {
		t.Fatalf("usage error: exit %d, want 2", code)
	}
}

func TestRunCLIGitRenameAndNUL(t *testing.T) {
	dir := t.TempDir()
	env := append(os.Environ(),
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=t",
		"GIT_AUTHOR_EMAIL=t@example.invalid",
		"GIT_COMMITTER_NAME=t",
		"GIT_COMMITTER_EMAIL=t@example.invalid",
	)
	git := func(args ...string) []byte {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = env
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return out
	}
	write := func(rel, body string) {
		t.Helper()
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	git("init", "-q", "-b", "main")
	write("AGENTS.md", "# rules\n")
	write("docs/guide.md", "# guide\n")
	git("add", ".")
	git("commit", "-qm", "base")

	// Rename a Tier 2 file into a Tier 0 path.
	git("mv", "AGENTS.md", "docs/old-agents.md")
	git("commit", "-qm", "rename agents into docs")

	bpPath := repoFile(t, "blueprint.json")

	// 1. git diff --no-renames --name-only -z via -files-from0 must classify as Tier 2.
	noRenamesOut := git("diff", "--no-renames", "--name-only", "-z", "HEAD~1", "HEAD")
	var out, errOut bytes.Buffer
	code := run([]string{"-blueprint", bpPath, "-lines", "1", "-files-from0", "-"}, bytes.NewReader(noRenamesOut), &out, &errOut)
	if code != 0 {
		t.Fatalf("-files-from0 rename: exit %d: %s", code, errOut.String())
	}
	var res Result
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("parse JSON: %v (%s)", err, out.String())
	}
	if res.Tier != 2 {
		t.Fatalf("-files-from0 rename: tier = %d, want 2 (%+v)", res.Tier, res)
	}

	// 2. git diff --name-status -z via -name-status-z must inspect both rename endpoints and classify as Tier 2.
	nameStatusOut := git("diff", "--name-status", "-z", "HEAD~1", "HEAD")
	if !bytes.Contains(nameStatusOut, []byte("R100\x00AGENTS.md\x00docs/old-agents.md\x00")) {
		t.Fatalf("expected rename record in git diff --name-status -z, got %q", nameStatusOut)
	}
	out.Reset()
	errOut.Reset()
	code = run([]string{"-blueprint", bpPath, "-lines", "1", "-name-status-z", "-"}, bytes.NewReader(nameStatusOut), &out, &errOut)
	if code != 0 {
		t.Fatalf("-name-status-z rename: exit %d: %s", code, errOut.String())
	}
	res = Result{}
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("parse JSON: %v (%s)", err, out.String())
	}
	if res.Tier != 2 {
		t.Fatalf("-name-status-z rename: tier = %d, want 2 (%+v)", res.Tier, res)
	}

	// 3. Special characters, spaces, quotes and non-ASCII filenames via NUL-delimited Git output.
	write(`docs/café "quoted" guide.md`, "# special\n")
	git("add", ".")
	git("commit", "-qm", "special docs")

	specialNoRenames := git("diff", "--no-renames", "--name-only", "-z", "HEAD~1", "HEAD")
	out.Reset()
	errOut.Reset()
	code = run([]string{"-blueprint", bpPath, "-lines", "1", "-files-from0", "-"}, bytes.NewReader(specialNoRenames), &out, &errOut)
	if code != 0 {
		t.Fatalf("-files-from0 special chars: exit %d: %s", code, errOut.String())
	}
	res = Result{}
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("parse JSON: %v (%s)", err, out.String())
	}
	if res.Tier != 0 {
		t.Fatalf("-files-from0 special chars: tier = %d, want 0 (%+v)", res.Tier, res)
	}

	specialNameStatus := git("diff", "--name-status", "-z", "HEAD~1", "HEAD")
	out.Reset()
	errOut.Reset()
	code = run([]string{"-blueprint", bpPath, "-lines", "1", "-name-status-z", "-"}, bytes.NewReader(specialNameStatus), &out, &errOut)
	if code != 0 {
		t.Fatalf("-name-status-z special chars: exit %d: %s", code, errOut.String())
	}
	res = Result{}
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("parse JSON: %v (%s)", err, out.String())
	}
	if res.Tier != 0 {
		t.Fatalf("-name-status-z special chars: tier = %d, want 0 (%+v)", res.Tier, res)
	}

	// 4. Copy from Tier 2 into Tier 0 path via -name-status-z must also classify as Tier 2.
	out.Reset()
	errOut.Reset()
	copyStream := "C100\x00AGENTS.md\x00docs/copied.md\x00"
	code = run([]string{"-blueprint", bpPath, "-lines", "1", "-name-status-z", "-"}, strings.NewReader(copyStream), &out, &errOut)
	if code != 0 {
		t.Fatalf("-name-status-z copy: exit %d: %s", code, errOut.String())
	}
	res = Result{}
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("parse JSON: %v (%s)", err, out.String())
	}
	if res.Tier != 2 {
		t.Fatalf("-name-status-z copy: tier = %d, want 2 (%+v)", res.Tier, res)
	}

	// 5. Malformed -name-status-z input fails closed with exit 1.
	for _, bad := range []string{"R100\x00AGENTS.md\x00", "M\x00", "Z\x00docs/a.md\x00"} {
		out.Reset()
		errOut.Reset()
		if code := run([]string{"-blueprint", bpPath, "-lines", "1", "-name-status-z", "-"}, strings.NewReader(bad), &out, &errOut); code != 1 {
			t.Fatalf("malformed name-status-z %q: exit %d, want 1", bad, code)
		}
	}

	// 6. Combining multiple file-list input flags returns exit 2.
	out.Reset()
	errOut.Reset()
	if code := run([]string{"-blueprint", bpPath, "-files-from", "-", "-files-from0", "-"}, strings.NewReader(""), &out, &errOut); code != 2 {
		t.Fatalf("conflicting input flags: exit %d, want 2", code)
	}
}

func TestRunCLIGitLiteralBackslashPath(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("literal backslash in filename is POSIX-only")
	}
	dir := t.TempDir()
	env := append(os.Environ(),
		"GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=t",
		"GIT_AUTHOR_EMAIL=t@example.invalid",
		"GIT_COMMITTER_NAME=t",
		"GIT_COMMITTER_EMAIL=t@example.invalid",
	)
	git := func(args ...string) []byte {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = env
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return out
	}

	git("init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("# base\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	git("add", ".")
	git("commit", "-qm", "base")

	// Create a real file named .github/workflows/..\notes.md (literal backslash in filename).
	wfDir := filepath.Join(dir, ".github", "workflows")
	if err := os.MkdirAll(wfDir, 0o700); err != nil {
		t.Fatal(err)
	}
	weirdFile := filepath.Join(wfDir, `..\notes.md`)
	if err := os.WriteFile(weirdFile, []byte("name: sneaky\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	git("add", ".")
	git("commit", "-qm", "add workflow with literal backslash")

	bpPath := repoFile(t, "blueprint.json")

	// 1. git diff --no-renames --name-only -z via -files-from0 must classify as Tier 2.
	noRenamesOut := git("diff", "--no-renames", "--name-only", "-z", "HEAD~1", "HEAD")
	if !bytes.Contains(noRenamesOut, []byte(".github/workflows/..\\notes.md\x00")) {
		t.Fatalf("expected literal backslash path in git diff output, got %q", noRenamesOut)
	}
	var out, errOut bytes.Buffer
	code := run([]string{"-blueprint", bpPath, "-lines", "1", "-files-from0", "-"}, bytes.NewReader(noRenamesOut), &out, &errOut)
	if code != 0 {
		t.Fatalf("-files-from0 backslash path: exit %d: %s", code, errOut.String())
	}
	var res Result
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("parse JSON: %v (%s)", err, out.String())
	}
	if res.Tier != 2 {
		t.Fatalf("-files-from0 backslash path: tier = %d, want 2 (%+v)", res.Tier, res)
	}

	// 2. git diff --name-status -z via -name-status-z must also classify as Tier 2.
	nameStatusOut := git("diff", "--name-status", "-z", "HEAD~1", "HEAD")
	out.Reset()
	errOut.Reset()
	code = run([]string{"-blueprint", bpPath, "-lines", "1", "-name-status-z", "-"}, bytes.NewReader(nameStatusOut), &out, &errOut)
	if code != 0 {
		t.Fatalf("-name-status-z backslash path: exit %d: %s", code, errOut.String())
	}
	res = Result{}
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		t.Fatalf("parse JSON: %v (%s)", err, out.String())
	}
	if res.Tier != 2 {
		t.Fatalf("-name-status-z backslash path: tier = %d, want 2 (%+v)", res.Tier, res)
	}
}

func TestTextPathsConvertBackslashesAndRejectTraversal(t *testing.T) {
	bpPath := repoFile(t, "blueprint.json")
	tier := func(t *testing.T, args []string, stdin string) (int, int) {
		t.Helper()
		var out, errOut bytes.Buffer
		code := run(append([]string{"-blueprint", bpPath, "-lines", "1"}, args...), strings.NewReader(stdin), &out, &errOut)
		if code != 0 {
			return code, -1
		}
		var res Result
		if err := json.Unmarshal(out.Bytes(), &res); err != nil {
			t.Fatalf("parse JSON: %v (%s)", err, out.String())
		}
		return code, res.Tier
	}
	if code, tr := tier(t, []string{`.github\workflows\notes.md`}, ""); code != 0 || tr != 2 {
		t.Fatalf("positional backslash: code %d tier %d, want 0/2", code, tr)
	}
	if code, tr := tier(t, []string{"-files-from", "-"}, ".github\\workflows\\notes.md\n"); code != 0 || tr != 2 {
		t.Fatalf("-files-from backslash: code %d tier %d, want 0/2", code, tr)
	}
	if code, _ := tier(t, []string{`.github\workflows\..\notes.md`}, ""); code != 1 {
		t.Fatalf("positional backslash traversal: exit %d, want 1", code)
	}
	if code, _ := tier(t, []string{"-files-from", "-"}, ".github\\workflows\\..\\notes.md\n"); code != 1 {
		t.Fatalf("-files-from backslash traversal: exit %d, want 1", code)
	}
	if code, _ := tier(t, []string{`C:\repo\docs\a.md`}, ""); code != 1 {
		t.Fatalf("positional Windows drive path: exit %d, want 1", code)
	}
	if code, _ := tier(t, []string{"-files-from", "-"}, "C:\\repo\\docs\\a.md\n"); code != 1 {
		t.Fatalf("-files-from Windows drive path: exit %d, want 1", code)
	}
	lit := ".github/workflows/..\\notes.md"
	if code, tr := tier(t, []string{"-files-from0", "-"}, lit+"\x00"); code != 0 || tr != 2 {
		t.Fatalf("-files-from0 literal backslash: code %d tier %d, want 0/2", code, tr)
	}
	if code, tr := tier(t, []string{"-name-status-z", "-"}, "M\x00"+lit+"\x00"); code != 0 || tr != 2 {
		t.Fatalf("-name-status-z literal backslash: code %d tier %d, want 0/2", code, tr)
	}
}

func TestCLIOmittedLinesCannotQualifyTier0(t *testing.T) {
	bpPath := repoFile(t, "blueprint.json")
	runTier := func(args ...string) Result {
		t.Helper()
		var out, errOut bytes.Buffer
		code := run(append([]string{"-blueprint", bpPath}, args...), strings.NewReader(""), &out, &errOut)
		if code != 0 {
			t.Fatalf("run(%v) exited %d stderr=%q", args, code, errOut.String())
		}
		var res Result
		if err := json.Unmarshal(out.Bytes(), &res); err != nil {
			t.Fatalf("parse JSON: %v (%s)", err, out.String())
		}
		return res
	}
	if res := runTier("docs/guide.md"); res.Tier != 1 {
		t.Fatalf("omitted -lines on docs must stay Tier 1, got %+v", res)
	}
	if res := runTier("-lines", "0", "docs/guide.md"); res.Tier != 0 {
		t.Fatalf("explicit -lines 0 on docs must qualify Tier 0, got %+v", res)
	}
}
