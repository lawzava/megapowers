package enforce

import (
	"path/filepath"
	"strings"
)

// Shell parsing helpers shared by the PreToolUse guards and the
// PostToolUse verification receipt.

// stripGroupDelimiters removes subshell and brace group delimiters around
// one simple command, so `(git commit -n)` and `{ git commit -n; }` are
// inspected as `git commit -n`.
func stripGroupDelimiters(tokens []string) []string {
	for len(tokens) > 0 {
		t := tokens[0]
		if t == "{" || t == "!" {
			tokens = tokens[1:]
			continue
		}
		if trimmed := strings.TrimLeft(t, "("); trimmed != t {
			if trimmed == "" {
				tokens = tokens[1:]
			} else {
				tokens = append([]string{trimmed}, tokens[1:]...)
			}
			continue
		}
		break
	}
	for len(tokens) > 0 {
		last := tokens[len(tokens)-1]
		if last == "}" {
			tokens = tokens[:len(tokens)-1]
			continue
		}
		if trimmed := strings.TrimRight(last, ")"); trimmed != last {
			if trimmed == "" {
				tokens = tokens[:len(tokens)-1]
			} else {
				tokens = append(tokens[:len(tokens)-1:len(tokens)-1], trimmed)
			}
			continue
		}
		break
	}
	return tokens
}

func stripLeadingEnvAndWrappers(tokens []string) []string {
	tokens, _ = stripLeadingEnvAndWrappersCollect(tokens)
	return tokens
}

// stripLeadingEnvAndWrappersCollect also returns the NAME=value assignments
// it removed, including those passed through `env`.
func stripLeadingEnvAndWrappersCollect(tokens []string) ([]string, []string) {
	var assigns []string
	for len(tokens) > 0 {
		t := tokens[0]
		if strings.Contains(t, "=") && !strings.HasPrefix(t, "-") && !strings.HasPrefix(t, "=") {
			assigns = append(assigns, t)
			tokens = tokens[1:]
			continue
		}
		switch filepath.Base(t) {
		case "env":
			tokens = tokens[1:]
			for len(tokens) > 0 {
				arg := tokens[0]
				if arg == "--" {
					tokens = tokens[1:]
					break
				}
				if arg == "-S" || arg == "--split-string" {
					if len(tokens) >= 2 {
						expanded := tokenizeShell(tokens[1])
						tokens = append(expanded, tokens[2:]...)
						continue
					}
					tokens = tokens[1:]
					continue
				}
				if strings.HasPrefix(arg, "-S") && len(arg) > 2 {
					expanded := tokenizeShell(strings.TrimPrefix(arg, "-S"))
					tokens = append(expanded, tokens[1:]...)
					continue
				}
				if strings.HasPrefix(arg, "--split-string=") {
					expanded := tokenizeShell(strings.TrimPrefix(arg, "--split-string="))
					tokens = append(expanded, tokens[1:]...)
					continue
				}
				if arg == "-u" || arg == "--unset" || arg == "-C" || arg == "--chdir" {
					if len(tokens) >= 2 {
						tokens = tokens[2:]
						continue
					}
					tokens = tokens[1:]
					continue
				}
				if strings.HasPrefix(arg, "-") {
					tokens = tokens[1:]
					continue
				}
				break
			}
			continue
		case "sudo":
			tokens = tokens[1:]
			for len(tokens) > 0 {
				arg := tokens[0]
				if arg == "--" {
					tokens = tokens[1:]
					break
				}
				if arg == "-u" || arg == "-g" || arg == "-C" || arg == "-h" || arg == "-p" || arg == "-r" || arg == "-t" || arg == "-U" {
					if len(tokens) >= 2 {
						tokens = tokens[2:]
						continue
					}
					tokens = tokens[1:]
					continue
				}
				if strings.HasPrefix(arg, "-") {
					tokens = tokens[1:]
					continue
				}
				break
			}
			continue
		case "command", "nohup", "exec":
			tokens = tokens[1:]
			for len(tokens) > 0 && strings.HasPrefix(tokens[0], "-") {
				arg := tokens[0]
				tokens = tokens[1:]
				if arg == "--" {
					break
				}
			}
			continue
		case "timeout":
			tokens = tokens[1:]
			for len(tokens) > 0 {
				arg := tokens[0]
				if arg == "--" {
					tokens = tokens[1:]
					break
				}
				if arg == "-k" || arg == "--kill-after" || arg == "-s" || arg == "--signal" {
					if len(tokens) >= 2 {
						tokens = tokens[2:]
						continue
					}
					tokens = tokens[1:]
					continue
				}
				if strings.HasPrefix(arg, "-") {
					tokens = tokens[1:]
					continue
				}
				break
			}
			if len(tokens) > 0 {
				tokens = tokens[1:] // duration argument
			}
			continue
		case "nice":
			tokens = tokens[1:]
			if len(tokens) >= 2 && (tokens[0] == "-n" || tokens[0] == "--adjustment") {
				tokens = tokens[2:]
			} else if len(tokens) > 0 && strings.HasPrefix(tokens[0], "-") {
				tokens = tokens[1:]
			}
			continue
		}
		break
	}
	return tokens, assigns
}

type heredocSpec struct {
	delimiter string
	stripTabs bool
}

func stripHeredocBodies(command string) string {
	if !strings.Contains(command, "<<") {
		return command
	}
	lines := strings.Split(command, "\n")
	out := make([]string, 0, len(lines))
	var pending []heredocSpec
	for _, line := range lines {
		if len(pending) > 0 {
			top := pending[0]
			candidate := line
			if top.stripTabs {
				candidate = strings.TrimLeft(candidate, "\t")
			}
			if candidate == top.delimiter {
				pending = pending[1:]
			}
			continue
		}
		out = append(out, line)
		var quote byte
		escaped := false
		for i := 0; i < len(line); i++ {
			c := line[i]
			if escaped {
				escaped = false
				continue
			}
			if quote == 0 && c == '\\' {
				escaped = true
				continue
			}
			if quote != 0 {
				if c == quote {
					quote = 0
				}
				continue
			}
			if c == '\'' || c == '"' {
				quote = c
				continue
			}
			if c == '<' && i+1 < len(line) && line[i+1] == '<' {
				if i+2 < len(line) && line[i+2] == '<' {
					i += 2
					continue
				}
				j := i + 2
				stripTabs := false
				if j < len(line) && line[j] == '-' {
					stripTabs = true
					j++
				}
				for j < len(line) && (line[j] == ' ' || line[j] == '\t') {
					j++
				}
				var delim strings.Builder
				var dq byte
				for j < len(line) {
					ch := line[j]
					if dq != 0 {
						if ch == dq {
							dq = 0
							j++
							continue
						}
						delim.WriteByte(ch)
						j++
						continue
					}
					if ch == '\'' || ch == '"' {
						dq = ch
						j++
						continue
					}
					if ch == '\\' && j+1 < len(line) {
						delim.WriteByte(line[j+1])
						j += 2
						continue
					}
					if ch == ' ' || ch == '\t' || ch == '\r' || ch == ';' || ch == '&' || ch == '|' || ch == '<' || ch == '>' || ch == '(' || ch == ')' {
						break
					}
					delim.WriteByte(ch)
					j++
				}
				if delim.Len() > 0 {
					pending = append(pending, heredocSpec{delimiter: delim.String(), stripTabs: stripTabs})
				}
				i = j - 1
			}
		}
	}
	return strings.Join(out, "\n")
}

func splitShellSegments(s string) []string {
	s = stripHeredocBodies(s)
	var segments []string
	var cur strings.Builder
	var quote byte
	escaped := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			continue
		}
		if quote == 0 && c == '\\' {
			escaped = true
			cur.WriteByte(c)
			continue
		}
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			cur.WriteByte(c)
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			cur.WriteByte(c)
			continue
		}
		if c == ';' || c == '\n' || c == '|' || c == '&' {
			if strings.TrimSpace(cur.String()) != "" {
				segments = append(segments, cur.String())
			}
			cur.Reset()
			if (c == '|' || c == '&') && i+1 < len(s) && s[i+1] == c {
				i++
			}
			continue
		}
		cur.WriteByte(c)
	}
	if strings.TrimSpace(cur.String()) != "" {
		segments = append(segments, cur.String())
	}
	return segments
}

func tokenizeShell(s string) []string {
	var tokens []string
	var cur strings.Builder
	var quote byte
	escaped := false
	inToken := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			inToken = true
			continue
		}
		if quote == 0 && c == '\\' {
			escaped = true
			inToken = true
			continue
		}
		if quote != 0 {
			if c == quote {
				quote = 0
			} else {
				cur.WriteByte(c)
			}
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			inToken = true
			continue
		}
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
			if inToken {
				tokens = append(tokens, cur.String())
				cur.Reset()
				inToken = false
			}
			continue
		}
		cur.WriteByte(c)
		inToken = true
	}
	if inToken {
		tokens = append(tokens, cur.String())
	}
	return tokens
}
