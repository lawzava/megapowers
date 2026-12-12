package brand

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// ParseCommandHead extracts the first executable token (unquoting POSIX single
// or double quotes) and the following argument token from a hook command string.
func ParseCommandHead(cmd string) (exe, nextArg string) {
	s := strings.TrimSpace(cmd)
	if s == "" {
		return "", ""
	}
	var rest string
	exe, rest = nextShellToken(s)
	nextArg, _ = nextShellToken(strings.TrimSpace(rest))
	return exe, nextArg
}

func nextShellToken(s string) (tok, rest string) {
	if s == "" {
		return "", ""
	}
	var b strings.Builder
	i := 0
	for i < len(s) {
		c := s[i]
		if c == ' ' || c == '\t' {
			break
		}
		if c == '\'' {
			i++
			for i < len(s) && s[i] != '\'' {
				b.WriteByte(s[i])
				i++
			}
			if i < len(s) {
				i++
			}
			continue
		}
		if c == '"' {
			i++
			for i < len(s) && s[i] != '"' {
				if s[i] == '\\' && i+1 < len(s) {
					i++
				}
				b.WriteByte(s[i])
				i++
			}
			if i < len(s) {
				i++
			}
			continue
		}
		if c == '\\' && i+1 < len(s) {
			i++
			b.WriteByte(s[i])
			i++
			continue
		}
		b.WriteByte(c)
		i++
	}
	return b.String(), s[i:]
}

// IsManagedHookCommand reports whether cmd is a single plain invocation of this
// brand's enforcement entrypoint (`<cli> enforce [flags...]` or
// `<enforce_binary> [flags...]`), with no compound shell operators (`&&`, `||`,
// `;`, `|`, `&`, newline, command substitution) that could hide an unrelated user command.
func IsManagedHookCommand(cmd string, b Meta) bool {
	tokens, compound := splitPlainShellTokens(cmd)
	if compound || len(tokens) == 0 {
		return false
	}
	exe := tokens[0]
	nextArg := ""
	if len(tokens) > 1 {
		nextArg = tokens[1]
	}
	norm := strings.ReplaceAll(exe, `\`, "/")
	base := filepath.Base(norm)
	base = strings.TrimSuffix(strings.ToLower(base), ".exe")
	if b.EnforceBinary != "" && base == strings.ToLower(b.EnforceBinary) {
		return true
	}
	if b.CLI != "" && base == strings.ToLower(b.CLI) && nextArg == "enforce" {
		return true
	}
	return false
}

func splitPlainShellTokens(cmd string) ([]string, bool) {
	s := strings.TrimSpace(cmd)
	if s == "" {
		return nil, false
	}
	var tokens []string
	i := 0
	for i < len(s) {
		for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i >= len(s) {
			break
		}
		var b strings.Builder
		for i < len(s) {
			c := s[i]
			if c == ' ' || c == '\t' {
				break
			}
			if c == ';' || c == '|' || c == '&' || c == '\n' || c == '\r' || c == '`' || c == '<' || c == '>' || c == '(' || c == ')' {
				return nil, true
			}
			if c == '$' && i+1 < len(s) && s[i+1] == '(' {
				return nil, true
			}
			if c == '\'' {
				i++
				for i < len(s) && s[i] != '\'' {
					b.WriteByte(s[i])
					i++
				}
				if i < len(s) {
					i++
				}
				continue
			}
			if c == '"' {
				i++
				for i < len(s) && s[i] != '"' {
					if s[i] == '`' || (s[i] == '$' && i+1 < len(s) && s[i+1] == '(') {
						return nil, true
					}
					if s[i] == '\\' && i+1 < len(s) {
						i++
					}
					b.WriteByte(s[i])
					i++
				}
				if i < len(s) {
					i++
				}
				continue
			}
			if c == '\\' && i+1 < len(s) {
				i++
				b.WriteByte(s[i])
				i++
				continue
			}
			b.WriteByte(c)
			i++
		}
		tokens = append(tokens, b.String())
	}
	return tokens, false
}

// HookModes reports configured command flags, not host decisions.
func HookModes(commands []string) string {
	var modes []string
	for _, cmd := range commands {
		args, compound := splitPlainShellTokens(cmd)
		i := slices.Index(args, "--mode")
		if compound || i < 0 || i+1 >= len(args) {
			continue
		}
		op := args[i+1]
		switch op {
		case "pre-tool-use", "bar-guard", "stop":
		default:
			continue
		}
		mode := "block"
		if slices.Contains(args, "--ask") {
			mode = "ask"
			if op == "stop" {
				mode = "ask (advisory)"
			}
		} else if slices.Contains(args, "--advisory") {
			mode = "advisory"
		}
		modes = append(modes, op+"="+mode)
	}
	slices.Sort(modes)
	return strings.Join(slices.Compact(modes), ", ")
}

// CompanionModes describes the bundled Claude companion's fixed hook flags.
const CompanionModes = "bar-guard=ask, pre-tool-use=ask, stop=ask (advisory)"

// OpenCodePluginStatus inspects only the structured `plugin` / `plugins` arrays
// of an OpenCode config object, avoiding false positives from unrelated fields.
func OpenCodePluginStatus(doc map[string]any, b Meta) (registered bool, legacy bool) {
	s := InspectOpenCode(doc, b)
	return s.Registered && !s.Disabled && !s.Invalid, s.Legacy
}

// OpenCodeConfig describes registration only. No package is imported or fetched.
type OpenCodeConfig struct {
	Registered, Disabled, Legacy, Invalid, NPM bool
	Mode                                       string
}

// OpenCodeNPMHint explains how to replace a name without adding a duplicate.
func OpenCodeNPMHint(path string, b Meta) string {
	return b.OpenCodePackage + " registered by npm name in " + path + " (resolution unverified); to switch to a local package, manually remove the stale name first, then run `" + b.CLI + " init --dry-run --harness opencode --opencode-package /absolute/path/to/packages/" + b.OpenCodePackage + "`"
}

// InspectOpenCode recognizes existing package names, pinned versions and local packages.
func InspectOpenCode(doc map[string]any, b Meta) (s OpenCodeConfig) {
	for _, key := range []string{"plugin", "plugins"} {
		list, ok := doc[key].([]any)
		if !ok {
			continue
		}
		for _, item := range list {
			// Older plugin arrays may pair a specifier with its options.
			if pair, ok := item.([]any); ok && len(pair) == 2 {
				item = map[string]any{"package": pair[0], "options": pair[1]}
			}
			var entry string
			switch v := item.(type) {
			case string:
				entry = strings.TrimSpace(v)
			case map[string]any:
				if p, ok := v["package"].(string); ok {
					entry = strings.TrimSpace(p)
				}
			}
			if entry == "" {
				continue
			}
			pinned := strings.HasPrefix(entry, b.OpenCodePackage+"@") && len(entry) > len(b.OpenCodePackage)+1
			if entry == b.OpenCodePackage || pinned || ValidOpenCodePackage(entry, b) {
				s.NPM = s.NPM || entry == b.OpenCodePackage || pinned
				obj, _ := item.(map[string]any)
				opts, _ := obj["options"].(map[string]any)
				_, provided := obj["options"]
				s.Invalid = s.Invalid || s.Registered || provided && opts == nil
				s.Registered = true
				s.Disabled = s.Disabled || obj["enabled"] == false || opts["enabled"] == false
				s.Mode = "host default (ask unless overridden)"
				if mode, provided := opts["mode"]; provided {
					s.Mode, _ = mode.(string)
					if !slices.Contains([]string{"ask", "block", "advisory"}, s.Mode) {
						s.Invalid = true
					}
				}
				if enabled, provided := opts["enabled"]; provided {
					if _, ok := enabled.(bool); !ok {
						s.Invalid = true
					}
				}
				continue
			}
			norm := strings.ReplaceAll(entry, `\`, "/")
			base := strings.TrimSuffix(strings.ToLower(filepath.Base(norm)), ".mjs")
			if base == strings.ToLower(b.EnforceBinary) || base == strings.ToLower(b.OpenCodePackage) {
				s.Legacy = true
			}
		}
	}
	return s
}

// ValidOpenCodePackage checks the package's declared server entrypoint on disk.
func ValidOpenCodePackage(path string, b Meta) bool {
	return filepath.IsAbs(path) && hasValidLocalPluginPackage(path, b)
}

// OpenCodeLocalPluginPath checks OpenCode's auto-loaded local plugin directories
// (~/.config/opencode/plugins and ~/.config/opencode/plugin) for a managed
// local plugin file or package directory with a resolvable regular JS/MJS/TS
// entrypoint that exports and references this brand's enforcement module.
func OpenCodeLocalPluginPath(homeDir string, b Meta) string {
	if strings.TrimSpace(homeDir) == "" {
		return ""
	}
	var names []string
	addName := func(s string) {
		s = strings.ToLower(strings.TrimSpace(s))
		if s == "" {
			return
		}
		for _, existing := range names {
			if existing == s {
				return
			}
		}
		names = append(names, s)
	}
	addName(b.OpenCodePackage)
	if b.OpenCodePackage != "" {
		addName(b.OpenCodePackage + "-enforce")
	}
	addName(b.EnforceBinary)
	if len(names) == 0 {
		return ""
	}
	isNameMatch := func(cand string) bool {
		for _, n := range names {
			if cand == n {
				return true
			}
		}
		return false
	}

	for _, dirName := range []string{"plugins", "plugin"} {
		pluginDir := filepath.Join(homeDir, ".config", "opencode", dirName)
		entries, err := os.ReadDir(pluginDir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			full := filepath.Join(pluginDir, e.Name())
			info, err := os.Stat(full)
			if err != nil {
				continue
			}
			lower := strings.ToLower(e.Name())
			if info.IsDir() {
				if !isNameMatch(lower) {
					continue
				}
				if hasValidLocalPluginPackage(full, b) {
					return full
				}
				continue
			}
			if !info.Mode().IsRegular() {
				continue
			}
			for _, ext := range []string{".js", ".mjs", ".ts"} {
				if strings.HasSuffix(lower, ext) && isNameMatch(strings.TrimSuffix(lower, ext)) {
					if isManagedPluginEntrypointFile(full, b) {
						return full
					}
				}
			}
		}
	}
	return ""
}

func hasValidLocalPluginPackage(dir string, b Meta) bool {
	pkgPath := filepath.Join(dir, "package.json")
	info, err := os.Stat(pkgPath)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	raw, err := os.ReadFile(pkgPath)
	if err != nil {
		return false
	}
	var manifest map[string]any
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return false
	}
	target := selectOpenCodePackageEntrypoint(manifest)
	if target == "" || filepath.IsAbs(target) {
		return false
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return false
	}
	cand := filepath.Join(realDir, filepath.FromSlash(target))
	resolved, err := filepath.EvalSymlinks(cand)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(realDir, resolved)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	st, err := os.Stat(resolved)
	if err != nil || !st.Mode().IsRegular() {
		return false
	}
	lower := strings.ToLower(resolved)
	if !(strings.HasSuffix(lower, ".js") || strings.HasSuffix(lower, ".mjs") || strings.HasSuffix(lower, ".ts")) {
		return false
	}
	return isManagedPluginEntrypointFile(resolved, b)
}

// selectOpenCodePackageEntrypoint picks the single entrypoint OpenCode loads
// from a local package manifest: exports["./server"] first, then exports["."]
// (or string exports), then main. Unrelated subpath exports (such as ./docs)
// are ignored.
func selectOpenCodePackageEntrypoint(manifest map[string]any) string {
	if exp, ok := manifest["exports"]; ok {
		switch x := exp.(type) {
		case string:
			return strings.TrimSpace(x)
		case map[string]any:
			if v, hasServer := x["./server"]; hasServer {
				return resolveExportCondition(v)
			}
			if v, hasDot := x["."]; hasDot {
				return resolveExportCondition(v)
			}
			// Conditional export map at top level (e.g. {"import": "./index.mjs"}).
			if s := resolveExportCondition(x); s != "" {
				return s
			}
			// Fall back to main only when exports is a valid map of unrelated
			// subpath exports (all keys start with "./"); reject malformed maps.
			if len(x) == 0 {
				return ""
			}
			for k := range x {
				if !strings.HasPrefix(k, "./") {
					return ""
				}
			}
		default:
			// Malformed exports value (e.g. number/bool/array): reject rather than falling back.
			return ""
		}
	}
	if mainField, ok := manifest["main"].(string); ok {
		return strings.TrimSpace(mainField)
	}
	return ""
}

func resolveExportCondition(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case map[string]any:
		for _, k := range []string{"import", "default", "node"} {
			if sub, ok := x[k]; ok {
				if s := resolveExportCondition(sub); s != "" {
					return s
				}
			}
		}
	}
	return ""
}

type jsTokenKind int

const (
	jsTokIdent jsTokenKind = iota
	jsTokNumber
	jsTokString
	jsTokRegex
	jsTokPunct
)

type jsToken struct {
	kind           jsTokenKind
	val            string
	closesStmtCond bool
}

func isManagedPluginEntrypointFile(path string, b Meta) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	buf, err := io.ReadAll(io.LimitReader(f, 64*1024))
	if err != nil {
		return false
	}
	tokens := lexJSTokens(string(buf))
	if len(tokens) == 0 {
		return false
	}

	markers := []string{}
	for _, m := range []string{b.EnforceBinary, b.OpenCodePackage} {
		m = strings.ToLower(strings.TrimSpace(m))
		if m != "" {
			markers = append(markers, m)
		}
	}
	if len(markers) == 0 {
		return false
	}
	matchesMarker := func(s string) bool {
		ls := strings.ToLower(s)
		for _, m := range markers {
			if strings.Contains(ls, m) {
				return true
			}
		}
		return false
	}
	identMatchesBrand := func(ident string) bool {
		norm := strings.ToLower(strings.ReplaceAll(ident, "_", ""))
		for _, m := range markers {
			compact := strings.ReplaceAll(m, "-", "")
			if compact != "" && strings.Contains(norm, compact) {
				return true
			}
		}
		return false
	}

	hasExport := false
	hasAnyDep := false
	hasBrandIdent := false
	var specs []string

	for i := 0; i < len(tokens); i++ {
		t := tokens[i]
		if t.kind != jsTokIdent {
			continue
		}
		if identMatchesBrand(t.val) {
			hasBrandIdent = true
		}
		switch t.val {
		case "export":
			if i+1 < len(tokens) {
				n := tokens[i+1]
				if (n.kind == jsTokIdent && (n.val == "default" || n.val == "const" || n.val == "let" || n.val == "var" || n.val == "function" || n.val == "async" || n.val == "class")) ||
					(n.kind == jsTokPunct && (n.val == "{" || n.val == "*")) {
					hasExport = true
				}
			}
		case "module":
			if i+3 < len(tokens) &&
				tokens[i+1].kind == jsTokPunct && tokens[i+1].val == "." &&
				tokens[i+2].kind == jsTokIdent && tokens[i+2].val == "exports" &&
				tokens[i+3].kind == jsTokPunct && tokens[i+3].val == "=" {
				hasExport = true
			}
		case "from":
			if i+1 < len(tokens) && tokens[i+1].kind == jsTokString {
				hasAnyDep = true
				specs = append(specs, tokens[i+1].val)
			}
		case "import":
			if i+1 < len(tokens) && tokens[i+1].kind == jsTokString {
				hasAnyDep = true
				specs = append(specs, tokens[i+1].val)
			} else if i+2 < len(tokens) && tokens[i+1].kind == jsTokPunct && tokens[i+1].val == "(" {
				hasAnyDep = true
				if tokens[i+2].kind == jsTokString {
					specs = append(specs, tokens[i+2].val)
				}
			}
		case "require":
			if i+2 < len(tokens) && tokens[i+1].kind == jsTokPunct && tokens[i+1].val == "(" {
				hasAnyDep = true
				if tokens[i+2].kind == jsTokString {
					specs = append(specs, tokens[i+2].val)
				}
			}
		}
	}

	if !hasExport {
		return false
	}

	baseDir := filepath.Dir(path)
	for _, rawSpec := range specs {
		spec := strings.TrimSpace(rawSpec)
		if !matchesMarker(spec) {
			continue
		}
		if strings.HasPrefix(spec, "./") || strings.HasPrefix(spec, "../") || strings.HasPrefix(spec, "/") {
			target := spec
			if !filepath.IsAbs(target) {
				target = filepath.Join(baseDir, filepath.FromSlash(spec))
			}
			st, err := os.Stat(target)
			if err == nil && st.Mode().IsRegular() {
				return true
			}
			return false
		}
		return true
	}

	// Self-contained plugin file (no external imports/re-exports/requires):
	// accept only if an actual JS identifier (not a string literal) matches the brand.
	return !hasAnyDep && hasBrandIdent
}

func lexJSTokens(src string) []jsToken {
	var tokens []jsToken
	var parenIsCond []bool
	for i := 0; i < len(src); {
		c := src[i]
		// Whitespace.
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' {
			i++
			continue
		}
		// Line comment.
		if c == '/' && i+1 < len(src) && src[i+1] == '/' {
			i += 2
			for i < len(src) && src[i] != '\n' {
				i++
			}
			continue
		}
		// Block comment.
		if c == '/' && i+1 < len(src) && src[i+1] == '*' {
			i += 2
			for i+1 < len(src) && !(src[i] == '*' && src[i+1] == '/') {
				i++
			}
			i += 2
			continue
		}
		// Regex literal (/.../) in expression-start position: consume without
		// scanning contents for keywords or identifiers.
		if c == '/' && canStartJSRegex(tokens) {
			i++
			inClass := false
			for i < len(src) && src[i] != '\n' && src[i] != '\r' {
				if src[i] == '\\' && i+1 < len(src) {
					i += 2
					continue
				}
				if src[i] == '[' {
					inClass = true
				} else if src[i] == ']' {
					inClass = false
				} else if src[i] == '/' && !inClass {
					i++
					for i < len(src) && isJSIdentPart(src[i]) {
						i++
					}
					break
				}
				i++
			}
			tokens = append(tokens, jsToken{kind: jsTokRegex})
			continue
		}
		// String literal ('...' or "...").
		if c == '\'' || c == '"' {
			quote := c
			i++
			var sb strings.Builder
			for i < len(src) && src[i] != quote {
				if src[i] == '\\' && i+1 < len(src) {
					i++
				}
				sb.WriteByte(src[i])
				i++
			}
			if i < len(src) {
				i++
			}
			tokens = append(tokens, jsToken{kind: jsTokString, val: sb.String()})
			continue
		}
		// Template literal (`...`) — consume as single string token so contents
		// are never misread as keywords.
		if c == '`' {
			i++
			var sb strings.Builder
			for i < len(src) && src[i] != '`' {
				if src[i] == '\\' && i+1 < len(src) {
					i++
				}
				sb.WriteByte(src[i])
				i++
			}
			if i < len(src) {
				i++
			}
			tokens = append(tokens, jsToken{kind: jsTokString, val: sb.String()})
			continue
		}
		// Numeric literal (prevents `6 / 2` from being misparsed as a regex literal).
		if c >= '0' && c <= '9' {
			start := i
			i++
			for i < len(src) && (isJSIdentPart(src[i]) || src[i] == '.') {
				i++
			}
			tokens = append(tokens, jsToken{kind: jsTokNumber, val: src[start:i]})
			continue
		}
		// Identifier.
		if isJSIdentStart(c) {
			start := i
			i++
			for i < len(src) && isJSIdentPart(src[i]) {
				i++
			}
			tokens = append(tokens, jsToken{kind: jsTokIdent, val: src[start:i]})
			continue
		}
		// Single-char punctuation (track control-flow header parens for regex disambiguation).
		tok := jsToken{kind: jsTokPunct, val: string(c)}
		if c == '(' {
			isCond := false
			isMemberCall := len(tokens) >= 2 && tokens[len(tokens)-2].kind == jsTokPunct && (tokens[len(tokens)-2].val == "." || tokens[len(tokens)-2].val == "#")
			if !isMemberCall && len(tokens) > 0 && tokens[len(tokens)-1].kind == jsTokIdent {
				switch tokens[len(tokens)-1].val {
				case "if", "while", "for", "with":
					isCond = true
				}
			}
			parenIsCond = append(parenIsCond, isCond)
		} else if c == ')' && len(parenIsCond) > 0 {
			tok.closesStmtCond = parenIsCond[len(parenIsCond)-1]
			parenIsCond = parenIsCond[:len(parenIsCond)-1]
		}
		tokens = append(tokens, tok)
		i++
	}
	return tokens
}

func isJSIdentStart(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '$'
}

func isJSIdentPart(c byte) bool {
	return isJSIdentStart(c) || (c >= '0' && c <= '9')
}

func canStartJSRegex(tokens []jsToken) bool {
	if len(tokens) == 0 {
		return true
	}
	prev := tokens[len(tokens)-1]
	switch prev.kind {
	case jsTokNumber, jsTokString, jsTokRegex:
		return false
	case jsTokPunct:
		if prev.val == ")" {
			return prev.closesStmtCond
		}
		return prev.val != "]"
	case jsTokIdent:
		switch prev.val {
		case "return", "throw", "case", "of", "in", "typeof", "void", "delete", "new", "yield", "await", "else", "do", "default":
			return true
		}
	}
	return false
}

// AntigravityHooksSummary describes managed hooks discovered in an Antigravity
// hooks.json file, validating flat vs grouped event shapes, handler types,
// regex matchers against actual Antigravity tool names, and required Tier 2 coverage.
type AntigravityHooksSummary struct {
	Commands       []string
	Events         map[string]bool
	HasPreShell    bool
	HasPreEdit     bool
	HasPostShell   bool
	HasPostEdit    bool
	Complete       bool
	MalformedShape bool
}

// antigravityMatcherMatches evaluates an Antigravity PreToolUse/PostToolUse
// matcher regex against an exact Antigravity tool name. Special wildcard "*"
// matches all tools; invalid regular expressions return (false, false).
func antigravityMatcherMatches(matcher, toolName string) (matched bool, valid bool) {
	m := strings.TrimSpace(matcher)
	if m == "" {
		return false, false
	}
	if m == "*" {
		return true, true
	}
	re, err := regexp.Compile("^(?:" + m + ")$")
	if err != nil {
		return false, false
	}
	return re.MatchString(toolName), true
}

var antigravityEditTools = []string{
	"edit_file",
	"write_file",
	"write_to_file",
	"replace_file_content",
	"multi_replace_file_content",
}

// InspectAntigravityHooks inspects active (not explicitly disabled via
// `"enabled": false`) named hook entries in an Antigravity hooks.json object,
// validating flat shapes for SessionStart/PreInvocation/PostInvocation/Stop,
// grouped (valid matcher regex + hooks) shapes for PreToolUse/PostToolUse, and
// handler type ("command" or omitted). Coverage is accumulated across groups
// for every tool the installer registers (run_command and all 5 edit/write tools).
func InspectAntigravityHooks(doc map[string]any, b Meta) AntigravityHooksSummary {
	res := AntigravityHooksSummary{Events: map[string]bool{}}
	if doc == nil {
		return res
	}
	validHandlerType := func(m map[string]any) bool {
		raw, present := m["type"]
		if !present {
			return true
		}
		s, ok := raw.(string)
		return ok && s == "command"
	}
	preMatched := map[string]bool{}
	postMatched := map[string]bool{}
	flatEvents := []string{"SessionStart", "PreInvocation", "PostInvocation", "Stop"}
	groupedEvents := []string{"PreToolUse", "PostToolUse"}
	for _, rawEntry := range doc {
		entry, ok := rawEntry.(map[string]any)
		if !ok {
			continue
		}
		if enabled, ok := entry["enabled"].(bool); ok && !enabled {
			continue
		}
		for _, event := range flatEvents {
			list, ok := entry[event].([]any)
			if !ok {
				continue
			}
			for _, item := range list {
				m, ok := item.(map[string]any)
				if !ok {
					continue
				}
				if nested, ok := m["hooks"].([]any); ok {
					for _, nh := range nested {
						if hm, ok := nh.(map[string]any); ok {
							if cmd, ok := hm["command"].(string); ok && IsManagedHookCommand(cmd, b) {
								res.MalformedShape = true
							}
						}
					}
					continue
				}
				if cmd, ok := m["command"].(string); ok && IsManagedHookCommand(cmd, b) {
					if !validHandlerType(m) {
						res.MalformedShape = true
						continue
					}
					res.Commands = append(res.Commands, cmd)
					res.Events[event] = true
				}
			}
		}
		for _, event := range groupedEvents {
			list, ok := entry[event].([]any)
			if !ok {
				continue
			}
			for _, item := range list {
				m, ok := item.(map[string]any)
				if !ok {
					continue
				}
				if cmd, ok := m["command"].(string); ok && IsManagedHookCommand(cmd, b) {
					res.MalformedShape = true
				}
				matcher, hasMatcher := m["matcher"].(string)
				nested, ok := m["hooks"].([]any)
				if !ok {
					continue
				}
				for _, nh := range nested {
					hm, ok := nh.(map[string]any)
					if !ok {
						continue
					}
					if cmd, ok := hm["command"].(string); ok && IsManagedHookCommand(cmd, b) {
						matchShell, validMatcher := antigravityMatcherMatches(matcher, "run_command")
						if !hasMatcher || !validMatcher || !validHandlerType(hm) {
							res.MalformedShape = true
							continue
						}
						res.Commands = append(res.Commands, cmd)
						res.Events[event] = true
						targetMap := preMatched
						if event == "PostToolUse" {
							targetMap = postMatched
						}
						if matchShell {
							targetMap["run_command"] = true
						}
						for _, tool := range antigravityEditTools {
							if okMatch, _ := antigravityMatcherMatches(matcher, tool); okMatch {
								targetMap[tool] = true
							}
						}
					}
				}
			}
		}
	}
	allEditsCovered := func(m map[string]bool) bool {
		for _, tool := range antigravityEditTools {
			if !m[tool] {
				return false
			}
		}
		return true
	}
	res.HasPreShell = preMatched["run_command"]
	res.HasPreEdit = allEditsCovered(preMatched)
	res.HasPostShell = postMatched["run_command"]
	res.HasPostEdit = allEditsCovered(postMatched)
	res.Complete = !res.MalformedShape &&
		res.Events["SessionStart"] &&
		res.HasPreShell &&
		res.HasPreEdit &&
		res.HasPostShell &&
		res.HasPostEdit &&
		res.Events["Stop"]
	return res
}

// ClaudeCompanionEnabled reports whether the companion plugin is enabled in
// Claude Code settings (`enabledPlugins["<companion>@<slug>"] == true` or
// `enabledPlugins["<companion>"] == true`).
func ClaudeCompanionEnabled(doc map[string]any, b Meta) bool {
	if doc == nil || b.CompanionPlugin == "" {
		return false
	}
	enabled, ok := doc["enabledPlugins"].(map[string]any)
	if !ok {
		return false
	}
	for k, v := range enabled {
		flag, ok := v.(bool)
		if !ok || !flag {
			continue
		}
		if k == b.CompanionPlugin || k == b.CompanionPlugin+"@"+b.Slug || strings.HasPrefix(k, b.CompanionPlugin+"@") {
			return true
		}
	}
	return false
}
