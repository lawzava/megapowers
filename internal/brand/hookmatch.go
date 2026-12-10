package brand

import (
	"path/filepath"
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

// OpenCodePluginStatus inspects only the structured `plugin` / `plugins` arrays
// of an OpenCode config object, avoiding false positives from unrelated fields.
func OpenCodePluginStatus(doc map[string]any, b Meta) (registered bool, legacy bool) {
	if doc == nil {
		return false, false
	}
	for _, key := range []string{"plugin", "plugins"} {
		list, ok := doc[key].([]any)
		if !ok {
			continue
		}
		for _, item := range list {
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
			if entry == b.OpenCodePackage {
				registered = true
				continue
			}
			norm := strings.ReplaceAll(entry, `\`, "/")
			base := strings.TrimSuffix(strings.ToLower(filepath.Base(norm)), ".mjs")
			if base == strings.ToLower(b.EnforceBinary) || base == strings.ToLower(b.OpenCodePackage) {
				legacy = true
			}
		}
	}
	return registered, legacy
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
