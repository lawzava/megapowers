package enforce

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Session guards run on every shell PreToolUse call. Unlike the external or
// destructive command check, MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL=1 never
// disables them: that switch approves external effects, not skipped hooks,
// unsigned commits, or guessed foreground delays.

var (
	sleepDurationPattern = regexp.MustCompile(`^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$`)
	hookDisablingEnv     = map[string]bool{"HUSKY=0": true, "LEFTHOOK=0": true, "HUSKY_SKIP_HOOKS=1": true}
	// Git options whose next token is a value, so a value such as `-m -n`
	// or `-m "--no-verify"` is not read as a flag.
	gitValueShortOpts = "mFCctoX"
	gitValueLongOpts  = map[string]bool{
		"--message": true, "--file": true, "--author": true, "--date": true, "--template": true,
		"--fixup": true, "--squash": true, "--trailer": true, "--cleanup": true, "--reuse-message": true,
		"--reedit-message": true, "--push-option": true, "--strategy": true, "--strategy-option": true,
		"--onto": true, "--exec": true, "--grep": true,
	}
)

// shellSegment is one simple command and the operator that ends it.
// background is true when the command, or an enclosing ( ... ) or { ...; }
// group, ends with a single `&`. subshell is true when the segment is inside
// a `( ... )` subshell group whose `set` options do not affect the outer shell.
type shellSegment struct {
	shellContext
	text       string
	sep        string
	background bool
	subshell   bool
	noErrexit  bool
}

// A list operator guards a whole pipeline, including every command in a
// grouped stage. Inner list operators must not change the outer context.
type shellContext struct {
	orRHS, andRHS, pipeline bool
}

func inspectSessionGuards(command string) string {
	if m := hookBypass(command, 0); m != "" {
		return fmt.Sprintf("Blocked hook or signing bypass (%s). Rule: never bypass hooks, checks, or commit signing; fix the failing hook or ask the user. MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL does not apply to this rule.", m)
	}
	if m := foregroundSleep(command, 0); m != "" {
		return fmt.Sprintf("Blocked foreground sleep (%s). Use bounded event waits or background watchers instead of foreground sleep: poll the event with a bounded loop (sleep inside a loop body is allowed), use a watch command such as `gh run watch`, or background the wait. MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL does not apply to this rule.", m)
	}
	return ""
}

func preToolUseVerdict(reason string, advisory, ask bool) hookResponse {
	if advisory {
		return hookResponse{HookSpecificOutput: &hookSpecificOutput{HookEventName: "PreToolUse", AdditionalContext: reason}}
	}
	if ask {
		return hookResponse{HookSpecificOutput: &hookSpecificOutput{HookEventName: "PreToolUse", PermissionDecision: "ask", PermissionDecisionReason: reason}}
	}
	return hookResponse{
		Decision: "block",
		Reason:   reason,
		HookSpecificOutput: &hookSpecificOutput{
			HookEventName:            "PreToolUse",
			PermissionDecision:       "deny",
			PermissionDecisionReason: reason,
		},
	}
}

func hookBypass(command string, depth int) string {
	if depth > 4 {
		return ""
	}
	for _, segment := range splitShellSegments(command) {
		tokens, assigns := stripLeadingEnvAndWrappersCollect(stripGroupDelimiters(tokenizeShell(segment)))
		for _, a := range assigns {
			if hookDisablingEnv[a] {
				return a + " hook-disabling prefix"
			}
		}
		if len(tokens) == 0 {
			continue
		}
		if inner, ok := nestedShellScript(tokens); ok {
			if m := hookBypass(inner, depth+1); m != "" {
				return m
			}
			continue
		}
		switch filepath.Base(tokens[0]) {
		case "export":
			for _, a := range tokens[1:] {
				if hookDisablingEnv[a] {
					return "export " + a
				}
			}
		case "git":
			if m := gitBypassFlag(tokens[1:]); m != "" {
				return m
			}
		}
	}
	return ""
}

func gitBypassFlag(args []string) string {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "-c" && strings.HasPrefix(strings.ToLower(args[i+1]), "core.hookspath=") {
			return "git -c core.hooksPath"
		}
	}
	sub, rest := gitSubcommand(args)
	if sub == "" {
		return ""
	}
	for i := 0; i < len(rest); i++ {
		a := rest[i]
		switch {
		case a == "--":
			return ""
		case a == "--no-verify" || a == "--no-gpg-sign":
			return "git " + sub + " " + a
		case gitValueLongOpts[a]:
			i++
		case strings.HasPrefix(a, "--"):
		case strings.HasPrefix(a, "-") && len(a) > 1:
			for j := 1; j < len(a); j++ {
				c := a[j]
				if c == 'n' && sub == "commit" {
					return "git commit -n (--no-verify)"
				}
				if c == 'S' || c == 'u' {
					break // optional attached value
				}
				if strings.IndexByte(gitValueShortOpts, c) >= 0 {
					if j == len(a)-1 {
						i++ // value is the next token
					}
					break
				}
			}
		}
	}
	return ""
}

func foregroundSleep(command string, depth int) string {
	if depth > 4 {
		return ""
	}
	loopDepth := 0
	for _, seg := range splitShellSegmentsDetailed(command) {
		tokens := tokenizeShell(seg.text)
		for len(tokens) > 0 {
			switch tokens[0] {
			case "do":
				loopDepth++
			case "done":
				if loopDepth > 0 {
					loopDepth--
				}
			case "then", "else", "elif", "time", "{", "}", "(", ")":
			default:
				goto stripped
			}
			tokens = tokens[1:]
		}
	stripped:
		if seg.background || loopDepth > 0 {
			continue
		}
		tokens = stripLeadingEnvAndWrappers(tokens)
		if len(tokens) == 0 {
			continue
		}
		if inner, ok := nestedShellScript(tokens); ok {
			if m := foregroundSleep(inner, depth+1); m != "" {
				return m
			}
			continue
		}
		if filepath.Base(tokens[0]) == "sleep" && nonZeroSleep(tokens[1:]) {
			return strings.Join(tokens, " ")
		}
	}
	return ""
}

func nonZeroSleep(args []string) bool {
	nonZero := false
	operands := false
	for _, a := range args {
		if !operands && a == "--" {
			operands = true // later arguments are durations
			continue
		}
		if !operands && strings.HasPrefix(a, "-") {
			return false // --help, --version
		}
		if strings.ContainsAny(a, "<>") {
			continue // redirection such as 2>&1
		}
		m := sleepDurationPattern.FindStringSubmatch(a)
		if m == nil {
			nonZero = true // variables, infinity, expressions
			continue
		}
		if v, err := strconv.ParseFloat(m[1], 64); err != nil || v != 0 {
			nonZero = true
		}
	}
	return nonZero
}

// splitShellSegmentsDetailed splits a command like splitShellSegments but
// keeps each segment's terminating operator, treats `>&`, `<&` and `&>` as
// redirections, and marks commands inside a backgrounded ( ... ) or
// { ...; } group as background. Text inside $( ... ) stays in one segment.
func splitShellSegmentsDetailed(s string) []shellSegment {
	s = stripHeredocBodies(s)
	var segs []shellSegment
	var cur strings.Builder
	var quote byte
	escaped := false
	substDepth := 0
	type group struct {
		start int
		close byte
		ctx   shellContext
	}
	var ctx shellContext
	var open []group
	var closed []group // closed groups waiting for their operator
	inSubshell := func() bool {
		for _, g := range open {
			if g.close == ')' {
				return true
			}
		}
		return false
	}
	flush := func(sep string) {
		hasCommand := strings.TrimSpace(cur.String()) != ""
		if hasCommand {
			segs = append(segs, shellSegment{shellContext: ctx, text: cur.String(), sep: sep, background: sep == "&", subshell: inSubshell()})
		}
		cur.Reset()
		if sep == "" || sep == ")" || (!hasCommand && len(closed) == 0) {
			return
		}
		pipe := sep == "|" || sep == "|&"
		if pipe && hasCommand {
			segs[len(segs)-1].pipeline = true
		}
		for _, g := range closed {
			for k := g.start; k < len(segs); k++ {
				if sep == "&" {
					segs[k].background = true
				}
				if pipe {
					segs[k].pipeline = true
				}
				if pipe || sep == "&&" || sep == "||" {
					segs[k].noErrexit = true
				}
			}
			if len(segs) > g.start && segs[len(segs)-1].sep == ")" {
				segs[len(segs)-1].sep = sep
			}
		}
		closed = nil
		if pipe {
			ctx.pipeline = true
			return
		}
		ctx = shellContext{}
		if len(open) > 0 {
			ctx = open[len(open)-1].ctx
		}
		ctx.orRHS = ctx.orRHS || sep == "||"
		ctx.andRHS = ctx.andRHS || sep == "&&"
	}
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
		atStart := strings.TrimSpace(cur.String()) == ""
		switch {
		case c == '\'' || c == '"':
			quote = c
			cur.WriteByte(c)
		case substDepth > 0:
			if c == '(' {
				substDepth++
			} else if c == ')' {
				substDepth--
			}
			cur.WriteByte(c)
		case c == '(' && atStart:
			flush("")
			open = append(open, group{start: len(segs), close: ')', ctx: ctx})
		case c == '{' && atStart && (i+1 == len(s) || s[i+1] == ' ' || s[i+1] == '\t' || s[i+1] == '\n'):
			flush("")
			open = append(open, group{start: len(segs), close: '}', ctx: ctx})
		case len(open) > 0 && atStart && c == open[len(open)-1].close:
			g := open[len(open)-1]
			open = open[:len(open)-1]
			ctx = g.ctx
			if len(segs) > g.start {
				// The final list terminator belongs to the group syntax.
				last := &segs[len(segs)-1]
				if last.sep == "" || last.sep == ";" || last.sep == "\n" {
					last.sep = ")"
				}
			}
			closed = append(closed, g)
		case c == ')' && len(open) > 0 && open[len(open)-1].close == ')':
			flush(")")
			g := open[len(open)-1]
			open = open[:len(open)-1]
			ctx = g.ctx
			closed = append(closed, g)
		case c == '(':
			substDepth++
			cur.WriteByte(c)
		case c == '&' && i > 0 && (s[i-1] == '>' || s[i-1] == '<'):
			cur.WriteByte(c)
		case c == '&' && i+1 < len(s) && s[i+1] == '>':
			cur.WriteByte(c)
		case c == ';' || c == '\n':
			flush(string(c))
		case c == '|' || c == '&':
			sep := string(c)
			if i+1 < len(s) && (s[i+1] == c || (c == '|' && s[i+1] == '&')) {
				sep += string(s[i+1])
				i++
			}
			flush(sep)
		default:
			cur.WriteByte(c)
		}
	}
	flush("")
	for k := range segs {
		if segs[k].sep == ")" {
			segs[k].sep = ""
		}
	}
	if n := len(segs); n > 0 && (segs[n-1].sep == ";" || segs[n-1].sep == "\n") {
		segs[n-1].sep = ""
	}
	return segs
}
