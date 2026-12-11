package maintain

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

type validation struct {
	name    string
	limit   time.Duration
	command []string
}

func runValidate(ctx context.Context, root string, args []string, stdout, stderr io.Writer) int {
	if len(args) != 0 {
		fmt.Fprintln(stderr, "usage: validate.sh")
		return 2
	}
	for _, required := range []string{"go", "git", "bash", "gofmt"} {
		if !executable(required) {
			fmt.Fprintf(stderr, "validate: required command not found: %s\n", required)
			return 2
		}
	}
	pass, fail := 0, 0
	total, catalogErr := checkCatalogBudgets(root)
	fmt.Fprintf(stdout, "  total catalog characters: %d (name + description)\n", total)
	if catalogErr != nil {
		fmt.Fprintf(stderr, "  FAIL skill catalog budgets\n%v\n", catalogErr)
		fail++
	} else {
		fmt.Fprintln(stdout, "  PASS skill catalog budgets")
		pass++
	}
	run := func(check validation) {
		checkCtx, cancel := deadline(ctx, check.limit)
		defer cancel()
		log := cappedBuffer{limit: 10 << 20}
		err := command(checkCtx, root, &log, &log, nil, check.command[0], check.command[1:]...)
		if err == nil {
			fmt.Fprintf(stdout, "  PASS %s\n", check.name)
			pass++
			return
		}
		if checkCtx.Err() != nil {
			fmt.Fprintf(stderr, "  FAIL %s (timed out after %s)\n", check.name, check.limit)
		} else {
			fmt.Fprintf(stderr, "  FAIL %s (exit %d)\n", check.name, exitCode(err))
		}
		lines := strings.Split(log.String(), "\n")
		if len(lines) > 200 {
			lines = lines[:200]
		}
		fmt.Fprintln(stderr, strings.Join(lines, "\n"))
		fail++
	}
	if err := validateManifestContract(root); err != nil {
		fmt.Fprintf(stderr, "  FAIL marketplace and manifest contract (exit 1)\n%s\n", err)
		fail++
	} else {
		fmt.Fprintln(stdout, "  PASS marketplace and manifest contract")
		pass++
	}

	shells, err := discoverShellFiles(root)
	if err != nil || len(shells) == 0 {
		fmt.Fprintln(stderr, "  FAIL shell syntax (input discovery)")
		fail++
	} else {
		syntaxCtx, cancel := deadline(ctx, 30*time.Second)
		syntaxErr := checkShellSyntax(syntaxCtx, root, shells)
		cancel()
		if syntaxErr != nil {
			fmt.Fprintf(stderr, "  FAIL shell syntax\n%s\n", syntaxErr)
			fail++
		} else {
			fmt.Fprintln(stdout, "  PASS shell syntax")
			pass++
		}
		if executableErr := checkExecutableFiles(root, shells); executableErr != nil {
			fmt.Fprintf(stderr, "  FAIL shell entrypoints executable\n%s\n", executableErr)
			fail++
		} else {
			fmt.Fprintln(stdout, "  PASS shell entrypoints executable")
			pass++
		}
		if executable("shellcheck") {
			var regularShells, commandShims []string
			for _, path := range shells {
				if strings.HasSuffix(path, ".cmd") {
					commandShims = append(commandShims, path)
				} else {
					regularShells = append(regularShells, path)
				}
			}
			if len(regularShells) > 0 {
				run(validation{"shell lint", 60 * time.Second, append([]string{"shellcheck", "--severity=warning"}, regularShells...)})
			}
			if len(commandShims) > 0 {
				run(validation{"polyglot command shim lint", 60 * time.Second, append([]string{"shellcheck", "--shell=sh", "--severity=warning"}, commandShims...)})
			}
		} else {
			fmt.Fprintln(stderr, "SKIPPED: shell lint (shellcheck not installed)")
		}
	}

	goFiles, err := discoverGoFiles(root)
	if err != nil || len(goFiles) == 0 {
		fmt.Fprintln(stderr, "  FAIL Go formatting (input discovery)")
		fail++
	} else {
		formatCtx, cancel := deadline(ctx, 30*time.Second)
		var unformatted bytes.Buffer
		formatErr := command(formatCtx, root, &unformatted, &unformatted, nil, "gofmt", append([]string{"-l"}, goFiles...)...)
		cancel()
		if formatErr != nil || unformatted.Len() != 0 {
			fmt.Fprintf(stderr, "  FAIL Go formatting (exit %d)\n%s", exitCode(formatErr), unformatted.String())
			fail++
		} else {
			fmt.Fprintln(stdout, "  PASS Go formatting")
			pass++
		}
	}
	if err := checkPluginFolderHoldsNoTests(root); err != nil {
		fmt.Fprintf(stderr, "  FAIL plugin folder holds only shipped files (exit 1)\n%s\n", err)
		fail++
	} else {
		fmt.Fprintln(stdout, "  PASS plugin folder holds only shipped files")
		pass++
	}
	if err := checkOpenCodeIndex(root); err != nil {
		fmt.Fprintf(stderr, "  FAIL OpenCode skill index\n%v\n", err)
		fail++
	} else {
		fmt.Fprintln(stdout, "  PASS OpenCode skill index")
		pass++
	}
	if report, err := checkDirectoryEdition(root); err != nil {
		fmt.Fprintf(stderr, "  FAIL OpenAI directory edition package (exit 1)\n%v\n", err)
		fail++
	} else if len(report.Errors) != 0 {
		fmt.Fprintln(stderr, "  FAIL OpenAI directory edition package (exit 1)")
		for _, issue := range report.Errors {
			fmt.Fprintf(stderr, "error: %s\n", issue)
		}
		fail++
	} else {
		fmt.Fprintln(stdout, "  PASS OpenAI directory edition package")
		pass++
	}
	run(validation{"Go vet", 2 * time.Minute, []string{"go", "vet", "./..."}})
	run(validation{"full-tree security lint", 60 * time.Second, []string{"go", "run", "./scripts/cmd/security-lint"}})
	// Freshness (docs/harness-support.md review age) is deliberately not part
	// of this gate: it ages on a calendar, not on content, and would turn
	// every PR/CI run red on a schedule unrelated to the change under review.
	// It stays enforced in the scheduled freshness workflow
	// (.github/workflows/freshness.yml) and in the release gate (runRelease's
	// gates list, scripts/check-freshness.sh).
	if runGoTests(ctx, root, stdout, stderr) {
		pass++
	} else {
		fail++
	}
	nodeTests, err := OpenCodeTestFiles(root)
	if err != nil {
		fmt.Fprintf(stderr, "  FAIL OpenCode enforcement plugin tests (%v)\n", err)
		fail++
	} else if executable("node") {
		args := append([]string{"node", "--test"}, nodeTests...)
		run(validation{"OpenCode enforcement plugin tests", 30 * time.Second, args})
	} else {
		fmt.Fprintln(stderr, "SKIPPED: OpenCode enforcement plugin tests (node not installed)")
	}
	if executable("node") {
		if pkgTests, pkgErr := PackageNodeTestFiles(root); pkgErr != nil {
			fmt.Fprintf(stderr, "  FAIL package Node tests (%v)\n", pkgErr)
			fail++
		} else if len(pkgTests) > 0 {
			args := append([]string{"node", "--test"}, pkgTests...)
			run(validation{"package Node tests", 30 * time.Second, args})
		}
	} else {
		fmt.Fprintln(stderr, "SKIPPED: package Node tests (node not installed)")
	}
	if executable("claude") {
		run(validation{"Claude marketplace strict validation", 90 * time.Second, []string{"claude", "plugin", "validate", "--strict", ".claude-plugin/marketplace.json"}})
		run(validation{"Claude plugin strict validation", 90 * time.Second, []string{"claude", "plugin", "validate", "--strict", "plugins/megapowers"}})
		if _, err := os.Stat(filepath.Join(root, "plugins/megapowers-factory/.claude-plugin/plugin.json")); err == nil {
			run(validation{"Claude factory companion strict validation", 90 * time.Second, []string{"claude", "plugin", "validate", "--strict", "plugins/megapowers-factory"}})
		}
	} else {
		fmt.Fprintln(stderr, "SKIPPED: Claude marketplace strict validation (claude not installed)")
		fmt.Fprintln(stderr, "SKIPPED: Claude plugin strict validation (claude not installed)")
	}
	fmt.Fprintf(stdout, "\n%d passed, %d failed\n", pass, fail)
	if fail != 0 {
		return 1
	}
	return 0
}

// OpenCodeTestFiles returns sorted repo-relative paths for all OpenCode
// enforcement Node test suites under extras/enforcement/opencode/*.test.mjs.
func OpenCodeTestFiles(root string) ([]string, error) {
	pattern := filepath.Join(root, "extras", "enforcement", "opencode", "*.test.mjs")
	matches, err := filepath.Glob(pattern)
	if err != nil {
		return nil, err
	}
	if len(matches) == 0 {
		return nil, fmt.Errorf("no test files matching %s", pattern)
	}
	relPaths := make([]string, 0, len(matches))
	for _, m := range matches {
		rel, err := filepath.Rel(root, m)
		if err != nil {
			return nil, err
		}
		relPaths = append(relPaths, filepath.ToSlash(rel))
	}
	sort.Strings(relPaths)
	return relPaths, nil
}

// PackageNodeTestFiles returns sorted repo-relative paths for standalone npm
// package Node test suites under packages/*/*.test.mjs (if packages/ exists).
func PackageNodeTestFiles(root string) ([]string, error) {
	pattern := filepath.Join(root, "packages", "*", "*.test.mjs")
	matches, err := filepath.Glob(pattern)
	if err != nil {
		return nil, err
	}
	relPaths := make([]string, 0, len(matches))
	for _, m := range matches {
		rel, err := filepath.Rel(root, m)
		if err != nil {
			return nil, err
		}
		relPaths = append(relPaths, filepath.ToSlash(rel))
	}
	sort.Strings(relPaths)
	return relPaths, nil
}

func checkCatalogBudgets(root string) (int, error) {
	pluginRoot := filepath.Join(root, "plugins/megapowers")
	if err := filepath.WalkDir(pluginRoot, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".md") {
			return nil
		}
		rel, err := filepath.Rel(pluginRoot, path)
		if err != nil {
			return err
		}
		if isSkillEntrypoint(filepath.ToSlash(rel)) {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if startsWithFrontmatter(data) {
			return fmt.Errorf("%s: markdown_frontmatter_unsupported: only skills/<name>/SKILL.md may start with YAML frontmatter", path)
		}
		return nil
	}); err != nil {
		return 0, err
	}
	paths, err := filepath.Glob(filepath.Join(root, "plugins/megapowers/skills/*/SKILL.md"))
	if err != nil || len(paths) == 0 {
		return 0, fmt.Errorf("no skill catalog found: %v", err)
	}
	total := 0
	var issues []string
	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			return total, err
		}
		fm, err := parseSkillFrontMatter(string(data))
		if err != nil {
			return total, fmt.Errorf("%s: %w", path, err)
		}
		chars := utf8.RuneCountInString(fm.Scalars["description"])
		total += chars + utf8.RuneCountInString(fm.Scalars["name"])
		if chars > 1024 {
			issues = append(issues, fmt.Sprintf("%s: description has %d characters (limit 1024)", path, chars))
		}
		// Count source bytes, including CRLF, rather than the parser's
		// normalized body used by the directory edition.
		bodyBytes := 0
		lines := bytes.SplitAfter(data, []byte("\n"))
		for i := 1; i < len(lines); i++ {
			if strings.TrimSpace(string(lines[i])) == "---" {
				bodyBytes = len(bytes.Join(lines[i+1:], nil))
				break
			}
		}
		if bodyBytes > 20000 {
			issues = append(issues, fmt.Sprintf("%s: body has %d bytes (limit 20000)", path, bodyBytes))
		}
	}
	if len(issues) > 0 {
		return total, fmt.Errorf("%s", strings.Join(issues, "\n"))
	}
	return total, nil
}

func checkShellSyntax(ctx context.Context, root string, files []string) error {
	for _, path := range files {
		log := cappedBuffer{limit: 1 << 20}
		if err := command(ctx, root, &log, &log, nil, "bash", "-n", path); err != nil {
			rel, relErr := filepath.Rel(root, path)
			if relErr != nil {
				rel = path
			}
			return fmt.Errorf("%s: %w\n%s", rel, err, strings.TrimSpace(log.String()))
		}
	}
	return nil
}

func checkExecutableFiles(root string, files []string) error {
	for _, path := range files {
		info, err := os.Stat(path)
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
			rel, relErr := filepath.Rel(root, path)
			if relErr != nil {
				rel = path
			}
			return fmt.Errorf("not executable: %s", rel)
		}
	}
	return nil
}

func validateManifestContract(root string) error {
	type plugin struct {
		Name   string          `json:"name"`
		Source json.RawMessage `json:"source"`
	}
	type marketplace struct {
		Name    string   `json:"name"`
		Plugins []plugin `json:"plugins"`
	}
	readMarketplace := func(rel string) (marketplace, error) {
		var value marketplace
		data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
		if err == nil {
			err = json.Unmarshal(data, &value)
		}
		return value, err
	}
	claude, err := readMarketplace(".claude-plugin/marketplace.json")
	if err != nil || claude.Name != "megapowers" || len(claude.Plugins) < 1 || len(claude.Plugins) > 2 || claude.Plugins[0].Name != "megapowers" {
		return fmt.Errorf("invalid Claude marketplace")
	}
	var claudeSource string
	if json.Unmarshal(claude.Plugins[0].Source, &claudeSource) != nil || claudeSource != "./plugins/megapowers" {
		return fmt.Errorf("claude marketplace source is not ./plugins/megapowers")
	}
	_, factoryDirErr := os.Stat(filepath.Join(root, "plugins/megapowers-factory"))
	hasFactoryDir := factoryDirErr == nil
	hasFactoryEntry := len(claude.Plugins) == 2
	if hasFactoryDir != hasFactoryEntry {
		return fmt.Errorf("claude marketplace companion entry and plugins/megapowers-factory directory must both exist or both be absent")
	}
	if hasFactoryEntry {
		var factorySource string
		if claude.Plugins[1].Name != "megapowers-factory" || json.Unmarshal(claude.Plugins[1].Source, &factorySource) != nil || factorySource != "./plugins/megapowers-factory" {
			return fmt.Errorf("claude marketplace companion entry is invalid")
		}
	}
	codex, err := readMarketplace(".agents/plugins/marketplace.json")
	if err != nil || codex.Name != "megapowers" || len(codex.Plugins) != 1 || codex.Plugins[0].Name != "megapowers" {
		return fmt.Errorf("invalid Codex marketplace")
	}
	var codexSource struct {
		Source, Path string
	}
	if json.Unmarshal(codex.Plugins[0].Source, &codexSource) != nil || codexSource.Source != "local" || codexSource.Path != "./plugins/megapowers" {
		return fmt.Errorf("codex marketplace source is not local ./plugins/megapowers")
	}
	claudeVersion, err := manifestVersion(filepath.Join(root, "plugins/megapowers/.claude-plugin/plugin.json"))
	if err != nil {
		return err
	}
	codexVersion, err := manifestVersion(filepath.Join(root, "plugins/megapowers/.codex-plugin/plugin.json"))
	if err != nil || claudeVersion != codexVersion {
		return fmt.Errorf("plugin manifest versions differ")
	}
	if hasFactoryDir {
		factoryVersion, err := namedManifestVersion(filepath.Join(root, "plugins/megapowers-factory/.claude-plugin/plugin.json"), "megapowers-factory")
		if err != nil || factoryVersion != claudeVersion {
			return fmt.Errorf("megapowers-factory manifest version invalid or differs from %s: %v", claudeVersion, err)
		}
		// Keep skills/ out of the companion plugin so `npx skills add` only discovers core skills.
		if _, err := os.Stat(filepath.Join(root, "plugins/megapowers-factory/skills")); !os.IsNotExist(err) {
			return fmt.Errorf("plugins/megapowers-factory must not contain a skills/ directory")
		}
	}
	if err := validateAgentPluginManifest(root, claudeVersion); err != nil {
		return err
	}
	changelog, err := os.ReadFile(filepath.Join(root, "CHANGELOG.md"))
	if err != nil || !bytes.Contains(changelog, []byte("## "+claudeVersion+" - ")) {
		return fmt.Errorf("CHANGELOG.md has no entry for %s", claudeVersion)
	}
	tracked, err := output(context.Background(), root, nil, "git", "ls-files", "plugins/*")
	if err != nil {
		return err
	}
	plugins := map[string]bool{}
	for _, line := range strings.Split(string(tracked), "\n") {
		parts := strings.Split(line, "/")
		if len(parts) > 1 {
			plugins[parts[1]] = true
		}
	}
	allowedPlugins := map[string]bool{"megapowers": true}
	if hasFactoryDir {
		allowedPlugins["megapowers-factory"] = true
	}
	if !plugins["megapowers"] || len(plugins) > len(allowedPlugins) {
		return fmt.Errorf("tracked plugins differ from allowed set")
	}
	for name := range plugins {
		if !allowedPlugins[name] {
			return fmt.Errorf("unexpected tracked plugin %q", name)
		}
	}
	return nil
}

const agentPluginsSchemaV1 = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"

func validAgentPluginName(name string) bool {
	if len(name) < 1 || len(name) > 64 {
		return false
	}
	if strings.Contains(name, "--") || strings.Contains(name, "..") {
		return false
	}
	isAlnum := func(b byte) bool { return (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') }
	if !isAlnum(name[0]) || !isAlnum(name[len(name)-1]) {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if !isAlnum(c) && c != '-' && c != '.' {
			return false
		}
	}
	return true
}

func decodeExactJSONString(raw json.RawMessage) (string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return "", fmt.Errorf("expected JSON string, got %s", string(trimmed))
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return "", err
	}
	return s, nil
}

func validateAgentPluginManifest(root, expectedVersion string) error {
	path := filepath.Join(root, "plugins/megapowers/plugin.json")
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("Agent Plugins 1.0 manifest missing: %w", err)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	var raw map[string]json.RawMessage
	if err := dec.Decode(&raw); err != nil {
		return fmt.Errorf("plugins/megapowers/plugin.json: %w", err)
	}
	if raw == nil {
		return fmt.Errorf("plugins/megapowers/plugin.json: manifest must be a JSON object")
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return fmt.Errorf("plugins/megapowers/plugin.json: unexpected trailing JSON data")
	}
	allowedKeys := map[string]bool{
		"$schema":     true,
		"name":        true,
		"version":     true,
		"description": true,
		"author":      true,
		"homepage":    true,
		"repository":  true,
		"license":     true,
		"keywords":    true,
	}
	for key, val := range raw {
		if !allowedKeys[key] {
			return fmt.Errorf("plugins/megapowers/plugin.json: disallowed or case-mismatched property %q", key)
		}
		if bytes.Equal(bytes.TrimSpace(val), []byte("null")) {
			return fmt.Errorf("plugins/megapowers/plugin.json: property %q must not be null", key)
		}
	}
	for _, stringKey := range []string{"$schema", "name", "version", "description", "homepage", "repository", "license"} {
		val, present := raw[stringKey]
		if !present {
			continue
		}
		if _, err := decodeExactJSONString(val); err != nil {
			return fmt.Errorf("plugins/megapowers/plugin.json: %s: %w", stringKey, err)
		}
	}
	if authorRaw, present := raw["author"]; present {
		trimmed := bytes.TrimSpace(authorRaw)
		if len(trimmed) == 0 || trimmed[0] != '{' {
			return fmt.Errorf("plugins/megapowers/plugin.json: author must be a JSON object")
		}
		var author map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &author); err != nil {
			return fmt.Errorf("plugins/megapowers/plugin.json: author: %w", err)
		}
		allowedAuthor := map[string]bool{"name": true, "email": true, "url": true}
		for ak, av := range author {
			if !allowedAuthor[ak] {
				return fmt.Errorf("plugins/megapowers/plugin.json: author has disallowed property %q", ak)
			}
			if _, err := decodeExactJSONString(av); err != nil {
				return fmt.Errorf("plugins/megapowers/plugin.json: author.%s: %w", ak, err)
			}
		}
	}
	if kwRaw, present := raw["keywords"]; present {
		trimmed := bytes.TrimSpace(kwRaw)
		if len(trimmed) == 0 || trimmed[0] != '[' {
			return fmt.Errorf("plugins/megapowers/plugin.json: keywords must be a JSON array of strings")
		}
		var items []json.RawMessage
		if err := json.Unmarshal(trimmed, &items); err != nil {
			return fmt.Errorf("plugins/megapowers/plugin.json: keywords: %w", err)
		}
		for i, item := range items {
			if _, err := decodeExactJSONString(item); err != nil {
				return fmt.Errorf("plugins/megapowers/plugin.json: keywords[%d]: %w", i, err)
			}
		}
	}
	schema, err := decodeExactJSONString(raw["$schema"])
	if err != nil || schema != agentPluginsSchemaV1 {
		return fmt.Errorf("plugins/megapowers/plugin.json: $schema=%q, want %q", schema, agentPluginsSchemaV1)
	}
	name, err := decodeExactJSONString(raw["name"])
	if err != nil || !validAgentPluginName(name) || name != "megapowers" {
		return fmt.Errorf("plugins/megapowers/plugin.json: name=%q, want megapowers", name)
	}
	version, err := decodeExactJSONString(raw["version"])
	if err != nil || version != expectedVersion {
		return fmt.Errorf("plugins/megapowers/plugin.json: version=%q, want %q", version, expectedVersion)
	}
	return nil
}

func discoverShellFiles(root string) ([]string, error) {
	var files []string
	for _, rel := range []string{"scripts", "evals"} {
		paths, err := regularFiles(filepath.Join(root, filepath.FromSlash(rel)), ".sh", ".bash", ".cmd")
		if err != nil {
			return nil, err
		}
		files = append(files, paths...)
	}
	for _, rel := range []string{"plugins/megapowers-factory/bin"} {
		dir := filepath.Join(root, filepath.FromSlash(rel))
		if _, err := os.Stat(dir); os.IsNotExist(err) {
			continue
		}
		paths, err := regularFiles(dir, ".sh", ".bash", ".cmd")
		if err != nil {
			return nil, err
		}
		files = append(files, paths...)
	}
	sort.Strings(files)
	return files, nil
}

func discoverGoFiles(root string) ([]string, error) {
	var files []string
	for _, rel := range []string{"scripts", "evals", "internal", "extras"} {
		paths, err := regularFiles(filepath.Join(root, filepath.FromSlash(rel)), ".go")
		if err != nil {
			return nil, err
		}
		files = append(files, paths...)
	}
	for _, rel := range []string{"cmd"} {
		dir := filepath.Join(root, filepath.FromSlash(rel))
		if _, err := os.Stat(dir); os.IsNotExist(err) {
			continue
		}
		paths, err := regularFiles(dir, ".go")
		if err != nil {
			return nil, err
		}
		files = append(files, paths...)
	}
	sort.Strings(files)
	return files, nil
}

// runGoTests runs go test with -json so a skipped test is named instead of
// counted as passed. Inside the Claude sandbox, TestRunAllReporting skipped
// on a socket denial and hid a stale assertion behind "PASS Go tests".
func runGoTests(ctx context.Context, root string, stdout, stderr io.Writer) bool {
	checkCtx, cancel := deadline(ctx, 10*time.Minute)
	defer cancel()
	events := &testEvents{log: cappedBuffer{limit: 10 << 20}, output: map[string][]string{}, last: map[string]int{}}
	err := command(checkCtx, root, events, events, nil, "go", "test", "./...", "-count=1", "-json")
	events.flush()
	if err != nil {
		if checkCtx.Err() != nil {
			fmt.Fprintf(stderr, "  FAIL Go tests (timed out after %s)\n", 10*time.Minute)
		} else {
			fmt.Fprintf(stderr, "  FAIL Go tests (exit %d)\n", exitCode(err))
		}
		lines := strings.Split(events.log.String(), "\n")
		if len(lines) > 200 {
			lines = lines[:200]
		}
		fmt.Fprintln(stderr, strings.Join(lines, "\n"))
		return false
	}
	if len(events.skipped) == 0 {
		fmt.Fprintln(stdout, "  PASS Go tests")
		return true
	}
	fmt.Fprintf(stdout, "  PASS Go tests (%d skipped)\n", len(events.skipped))
	for _, name := range events.skipped {
		fmt.Fprintf(stdout, "    skipped: %s\n", name)
	}
	return true
}

// testEvents reads go test -json output line by line. exec.Cmd serializes
// writes when stdout and stderr share this writer. log keeps only output of
// tests and packages that failed, plus non-JSON text such as build errors,
// so a failure report is not filled with passing output.
type testEvents struct {
	pending []byte
	log     cappedBuffer
	output  map[string][]string
	last    map[string]int
	seq     int
	skipped []string
}

func (e *testEvents) Write(p []byte) (int, error) {
	e.pending = append(e.pending, p...)
	for {
		i := bytes.IndexByte(e.pending, '\n')
		if i < 0 {
			return len(p), nil
		}
		e.line(e.pending[:i])
		e.pending = e.pending[i+1:]
	}
}

// blockLines caps one test's output in the failure report, so a noisy test
// cannot push other diagnostics past the report's line limit.
const blockLines = 40

// writeBlock writes one test's buffered output, keeping its last lines,
// where a failure usually ends.
func (e *testEvents) writeBlock(key string) {
	lines := strings.SplitAfter(strings.Join(e.output[key], ""), "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) > blockLines {
		dropped := len(lines) - blockLines
		lines = append([]string{fmt.Sprintf("... %d earlier lines of this test omitted\n", dropped)}, lines[dropped:]...)
	}
	_, _ = e.log.Write([]byte(strings.Join(lines, "")))
	delete(e.output, key)
}

func (e *testEvents) flush() {
	if len(e.pending) > 0 {
		e.line(e.pending)
		e.pending = nil
	}
}

func (e *testEvents) line(raw []byte) {
	var event struct {
		Action, Package, Test, Output, ImportPath string
	}
	if json.Unmarshal(raw, &event) != nil || event.Action == "" {
		// Build failures and other stderr text are not JSON events.
		_, _ = e.log.Write(append(append([]byte{}, raw...), '\n'))
		return
	}
	key := event.Package + "\x00" + event.Test
	switch event.Action {
	case "output":
		e.output[key] = append(e.output[key], event.Output)
		e.seq++
		e.last[key] = e.seq
	case "skip":
		if event.Test != "" {
			e.skipped = append(e.skipped, event.Package+" "+event.Test)
		}
		delete(e.output, key)
	case "pass":
		delete(e.output, key)
	case "fail":
		if event.Test != "" {
			e.writeBlock(key)
			return
		}
		// A package failure also flushes output of tests that never got
		// their own fail event, such as a test that called os.Exit. The
		// test that wrote last is most likely the one that exited, so it
		// goes first and survives the report's line cap.
		prefix := event.Package + "\x00"
		var keys []string
		for k := range e.output {
			if strings.HasPrefix(k, prefix) {
				keys = append(keys, k)
			}
		}
		sort.Slice(keys, func(i, j int) bool { return e.last[keys[i]] > e.last[keys[j]] })
		for _, k := range keys {
			e.writeBlock(k)
		}
	case "build-output":
		// Compiler and linker diagnostics arrive as build events, not as
		// test output.
		_, _ = e.log.Write([]byte(event.Output))
	}
}
