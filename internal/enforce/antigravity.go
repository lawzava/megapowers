package enforce

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

type antigravityToolCall struct {
	ID   string         `json:"id"`
	Name string         `json:"name"`
	Args map[string]any `json:"args"`
}

var agyCommandExitedRe = regexp.MustCompile(`^Command exited with code (-?\d+)\.?\s*$`)

func isAntigravityHarness(harnessName string) bool {
	return harnessName == "antigravity" || harnessName == "agy"
}

func normalizeAntigravityInput(input *hookInput, resolvedMode string) {
	if input.HookEventName == "" && strings.TrimSpace(input.AgyHookEventName) != "" {
		input.HookEventName = strings.TrimSpace(input.AgyHookEventName)
	}
	if strings.TrimSpace(input.CWD) == "" {
		for _, root := range input.AgyWorkspacePaths {
			if strings.TrimSpace(root) != "" {
				input.CWD = strings.TrimSpace(root)
				break
			}
		}
	}
	baseID := strings.TrimSpace(input.SessionID)
	if baseID == "" {
		baseID = strings.TrimSpace(input.AgyConversationID)
	}
	repoKey := canonicalRepoRoot(input.CWD)
	if baseID != "" {
		// Always scope Antigravity receipts by canonical repo/workspace root
		// (even if session_id was explicitly provided) so a passing check in
		// repo B never clears unverified edits made in repo A.
		if repoKey != "" && !strings.HasSuffix(baseID, "::"+repoKey) {
			input.SessionID = baseID + "::" + repoKey
		} else {
			input.SessionID = baseID
		}
	}

	isPostTool := resolvedMode == "post-tool-use" || strings.EqualFold(strings.TrimSpace(input.HookEventName), "PostToolUse")
	// Always derive ToolName from native Antigravity toolCall (preventing caller-supplied
	// tool_name aliases like "shell" from bypassing normalization or crediting tool_response).
	if input.AgyToolCall != nil {
		input.ToolName = mapAntigravityToolName(input.AgyToolCall.Name)
		copied := make(map[string]any, len(input.AgyToolCall.Args)+4)
		for k, v := range input.AgyToolCall.Args {
			copied[k] = v
		}
		input.ToolInput = copied
		normalizeAntigravityToolArgs(input.ToolInput)
	} else if isPostTool {
		input.ToolName = ""
		input.ToolInput = nil
	}

	if isPostTool {
		// Clear any caller-supplied tool_response / toolResponse on EVERY Antigravity
		// PostToolUse event before deriving verified results from the native toolCall.
		input.ToolResponse = nil
		if strings.EqualFold(input.ToolName, "run_command") {
			cmdLine := firstString(input.ToolInput, "command", "cmd", "CommandLine")
			if strings.TrimSpace(input.AgyError) != "" {
				input.ToolResponse = map[string]any{"exit_code": float64(1), "error": strings.TrimSpace(input.AgyError)}
			} else if isDaemon, _ := input.ToolInput["IsDaemon"].(bool); isDaemon {
				input.ToolResponse = nil
			} else if !commandTargetsSameRepo(cmdLine, input.CWD, repoKey, 0) {
				// Neither credit nor charge another repository's command.
				input.ToolName = ""
			} else if input.AgyStepIdx != nil {
				if resp := readAntigravityCommandStepResult(input.AgyTranscriptPath, *input.AgyStepIdx); resp != nil {
					input.ToolResponse = resp
				}
			}
		}
	}

	if input.AgyContinuationActive {
		input.StopHookActive = true
	}
	if input.AgyFullyIdle != nil && !*input.AgyFullyIdle {
		input.StopHookActive = true
	}
	if tr := strings.TrimSpace(input.AgyTerminationReason); tr != "" && !strings.EqualFold(tr, "NO_TOOL_CALL") {
		input.StopHookActive = true
	}
	isStop := resolvedMode == "stop" || strings.EqualFold(strings.TrimSpace(input.HookEventName), "Stop")
	if isStop && !input.StopHookActive && strings.TrimSpace(input.LastAssistantMessage) == "" {
		if msg := readLastAntigravityAssistantMessage(input.AgyTranscriptPath); msg != "" {
			input.LastAssistantMessage = msg
		} else if strings.TrimSpace(input.AgyTerminationReason) == "" || strings.EqualFold(strings.TrimSpace(input.AgyTerminationReason), "NO_TOOL_CALL") {
			input.LastAssistantMessage = "Done."
		}
	}
}

// commandTargetsSameRepo uses the same shell segment/token parser as
// verificationRuns to track directory changes (cd/pushd, late -C/--directory/
// --prefix/--manifest-path flags, and nested sh/bash -c scripts) and denies
// verification credit whenever any target leaves expectedRepoRoot or cannot be
// resolved.
func commandTargetsSameRepo(cmdLine, cwd, expectedRepoRoot string, depth int) bool {
	if depth > 4 || expectedRepoRoot == "" || strings.TrimSpace(cwd) == "" {
		return false
	}
	logicalDir, err := filepath.Abs(strings.TrimSpace(cwd))
	if err != nil {
		return false
	}
	curDir, err := filepath.EvalSymlinks(logicalDir)
	if err != nil || canonicalRepoRoot(curDir) != expectedRepoRoot {
		return false
	}
	checkDirFrom := func(baseDir, raw string, isFile bool) (logicalNext, physicalNext string, ok bool) {
		dir := strings.TrimSpace(raw)
		if dir == "" || dir == "-" || strings.ContainsAny(dir, "$`*?~") {
			return "", "", false
		}
		target := dir
		if !filepath.IsAbs(target) {
			target = filepath.Join(baseDir, filepath.FromSlash(dir))
		}
		target = filepath.Clean(target)
		checkTarget := target
		if isFile {
			checkTarget = filepath.Dir(target)
		}
		resolved, err := filepath.EvalSymlinks(checkTarget)
		if err != nil {
			return "", "", false
		}
		if canonicalRepoRoot(resolved) != expectedRepoRoot {
			return "", "", false
		}
		return target, resolved, true
	}

	logicalPhys := curDir
	for _, seg := range splitShellSegmentsDetailed(cmdLine) {
		tokens := stripLeadingEnvAndWrappers(tokenizeShell(seg.text))
		if len(tokens) == 0 {
			continue
		}
		if tokens[0] == "builtin" && len(tokens) > 1 {
			tokens = tokens[1:]
		}
		head := filepath.Base(tokens[0])
		if head == "cd" || head == "pushd" {
			arg := ""
			afterDoubleDash := false
			for _, tok := range tokens[1:] {
				if !afterDoubleDash && tok == "--" {
					afterDoubleDash = true
					continue
				}
				if !afterDoubleDash && strings.HasPrefix(tok, "-") && tok != "-" {
					continue
				}
				arg = tok
				break
			}
			// Require BOTH logical (bash default `cd -L`) and physical (`cd -P`)
			// resolutions to remain inside expectedRepoRoot.
			nextLog, nextLogPhys, okLog := checkDirFrom(logicalDir, arg, false)
			_, nextPhys, okPhys := checkDirFrom(curDir, arg, false)
			if !okLog || !okPhys {
				return false
			}
			if !seg.subshell {
				logicalDir = nextLog
				logicalPhys = nextLogPhys
				curDir = nextPhys
			}
			continue
		}
		if head == "popd" {
			return false
		}
		// Evaluate command-level directory flags (-C, --directory, --prefix,
		// --manifest-path) and nested shell scripts from EVERY viable physical
		// working directory (both logical `cd -L` and physical `cd -P` states).
		startDirs := []string{curDir}
		if logicalPhys != curDir {
			startDirs = append(startDirs, logicalPhys)
		}
		for _, startDir := range startDirs {
			cmdDir := startDir
			for i := 1; i < len(tokens); i++ {
				tok := tokens[i]
				switch {
				case tok == "-C" || tok == "--directory":
					if i+1 >= len(tokens) {
						return false
					}
					_, nextDir, ok := checkDirFrom(cmdDir, tokens[i+1], false)
					if !ok {
						return false
					}
					cmdDir = nextDir
					i++
				case strings.HasPrefix(tok, "-C") && len(tok) > 2:
					_, nextDir, ok := checkDirFrom(cmdDir, tok[2:], false)
					if !ok {
						return false
					}
					cmdDir = nextDir
				case strings.HasPrefix(tok, "--directory="):
					_, nextDir, ok := checkDirFrom(cmdDir, strings.TrimPrefix(tok, "--directory="), false)
					if !ok {
						return false
					}
					cmdDir = nextDir
				case tok == "--prefix":
					if i+1 >= len(tokens) {
						return false
					}
					if _, _, ok := checkDirFrom(cmdDir, tokens[i+1], false); !ok {
						return false
					}
					i++
				case strings.HasPrefix(tok, "--prefix="):
					if _, _, ok := checkDirFrom(cmdDir, strings.TrimPrefix(tok, "--prefix="), false); !ok {
						return false
					}
				case tok == "--manifest-path":
					if i+1 >= len(tokens) {
						return false
					}
					if _, _, ok := checkDirFrom(cmdDir, tokens[i+1], true); !ok {
						return false
					}
					i++
				case strings.HasPrefix(tok, "--manifest-path="):
					if _, _, ok := checkDirFrom(cmdDir, strings.TrimPrefix(tok, "--manifest-path="), true); !ok {
						return false
					}
				}
			}
			if inner, ok := nestedShellScript(tokens); ok {
				if !commandTargetsSameRepo(inner, cmdDir, expectedRepoRoot, depth+1) {
					return false
				}
			}
		}
	}
	return true
}

func canonicalRepoRoot(cwd string) string {
	dir := strings.TrimSpace(cwd)
	if dir == "" {
		return ""
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return ""
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return ""
	}
	cmd := exec.Command("git", "-C", resolved, "rev-parse", "--show-toplevel")
	if out, err := cmd.Output(); err == nil {
		top := strings.TrimSpace(string(out))
		if top != "" {
			if rTop, err := filepath.EvalSymlinks(top); err == nil {
				top = rTop
			}
			return filepath.ToSlash(filepath.Clean(top))
		}
	}
	return filepath.ToSlash(filepath.Clean(resolved))
}

func mapAntigravityToolName(name string) string {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "run_command":
		return "run_command"
	case "edit_file", "replace_file_content", "multi_replace_file_content":
		return "edit"
	case "write_file", "write_to_file":
		return "write"
	default:
		return strings.TrimSpace(name)
	}
}

func normalizeAntigravityToolArgs(args map[string]any) {
	if args == nil {
		return
	}
	if _, ok := args["file_path"]; !ok {
		if p := firstString(args, "Path", "TargetFile"); p != "" {
			args["file_path"] = p
		}
	}
	if _, ok := args["content"]; !ok {
		if c := firstString(args, "Content", "CodeContent"); c != "" {
			args["content"] = c
		}
	}
	if _, ok := args["new_string"]; !ok {
		if r := firstString(args, "Replacement", "ReplacementContent"); r != "" {
			args["new_string"] = r
		}
	}
	if _, ok := args["edits"]; !ok {
		for _, key := range []string{"Edits", "ReplacementChunks"} {
			rawEdits, ok := args[key].([]any)
			if !ok || len(rawEdits) == 0 {
				continue
			}
			normalized := make([]any, 0, len(rawEdits))
			for _, item := range rawEdits {
				m, ok := item.(map[string]any)
				if !ok {
					continue
				}
				entry := make(map[string]any, len(m)+1)
				for k, v := range m {
					entry[k] = v
				}
				if _, hasNew := entry["new_string"]; !hasNew {
					if r := firstString(entry, "Replacement", "ReplacementContent"); r != "" {
						entry["new_string"] = r
					}
				}
				normalized = append(normalized, entry)
			}
			args["edits"] = normalized
			break
		}
	}
}

func translateAntigravityResponse(mode string, resp hookResponse, advisory bool) map[string]any {
	switch mode {
	case "session-start", "post-compact":
		if resp.HookSpecificOutput != nil && strings.TrimSpace(resp.HookSpecificOutput.AdditionalContext) != "" {
			return map[string]any{
				"injectSteps": []map[string]any{
					{
						"systemMessage": map[string]any{
							"systemMessage": resp.HookSpecificOutput.AdditionalContext,
						},
					},
				},
			}
		}
		return map[string]any{}
	case "pre-tool-use", "bar-guard":
		out := map[string]any{"decision": "allow"}
		if resp.HookSpecificOutput != nil {
			switch resp.HookSpecificOutput.PermissionDecision {
			case "deny":
				out["decision"] = "deny"
				if resp.HookSpecificOutput.PermissionDecisionReason != "" {
					out["reason"] = resp.HookSpecificOutput.PermissionDecisionReason
				}
			case "ask":
				out["decision"] = "ask"
				if resp.HookSpecificOutput.PermissionDecisionReason != "" {
					out["reason"] = resp.HookSpecificOutput.PermissionDecisionReason
				}
			default:
				if resp.HookSpecificOutput.AdditionalContext != "" {
					out["reason"] = resp.HookSpecificOutput.AdditionalContext
				}
			}
		}
		return out
	case "post-tool-use", "post-edit-bar-guard":
		// Antigravity PostToolUse supports only {} or overwriteResult (which replaces
		// the tool output); return {} so receipts update without clobbering output.
		return map[string]any{}
	case "stop":
		// Antigravity Stop has no non-blocking advisory output; only decision:continue
		// (which forces another model turn). Reserve forced continuation strictly for
		// block mode (resp.Decision == "block") so --ask and --advisory stay non-blocking.
		if advisory || resp.Decision != "block" {
			return map[string]any{}
		}
		if msg := strings.TrimSpace(resp.Reason); msg != "" {
			return map[string]any{
				"decision": "continue",
				"reason":   msg,
			}
		}
		return map[string]any{}
	default:
		return map[string]any{}
	}
}

func readSafeTranscriptLines(transcriptPath string) [][]byte {
	p := strings.TrimSpace(transcriptPath)
	if p == "" || !filepath.IsAbs(p) {
		return nil
	}
	clean := filepath.Clean(p)
	// Reject symlinked ancestor components or symlinked transcript files.
	resolved, err := filepath.EvalSymlinks(clean)
	if err != nil || resolved != clean {
		return nil
	}
	// Open non-blocking without following symlinks so FIFOs/devices cannot hang the hook.
	f, err := openNonBlockNoFollow(clean)
	if err != nil {
		return nil
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}

	const tailLimit = 256 * 1024
	truncatedHead := false
	if info.Size() > tailLimit {
		if _, err := f.Seek(info.Size()-tailLimit, io.SeekStart); err != nil {
			return nil
		}
		truncatedHead = true
	}
	raw, err := io.ReadAll(io.LimitReader(f, tailLimit))
	if err != nil {
		return nil
	}
	if truncatedHead {
		if nl := bytes.IndexByte(raw, '\n'); nl >= 0 {
			raw = raw[nl+1:]
		}
	}
	var lines [][]byte
	sc := bufio.NewScanner(bytes.NewReader(raw))
	sc.Buffer(make([]byte, 0, 64*1024), tailLimit)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) > 0 {
			cp := make([]byte, len(line))
			copy(cp, line)
			lines = append(lines, cp)
		}
	}
	return lines
}

// readAntigravityCommandStepResult parses ONLY the Antigravity completion header
// (Created At / Completed At / Command exited with code N.) before any
// "Command output:" body on the matching completed GENERIC transcript step.
func readAntigravityCommandStepResult(transcriptPath string, stepIdx int) map[string]any {
	lines := readSafeTranscriptLines(transcriptPath)
	for i := len(lines) - 1; i >= 0; i-- {
		var entry struct {
			StepIndex *int   `json:"step_index"`
			Type      string `json:"type"`
			Status    string `json:"status"`
			Content   string `json:"content"`
		}
		if json.Unmarshal(lines[i], &entry) != nil || entry.StepIndex == nil || *entry.StepIndex != stepIdx {
			continue
		}
		if entry.Type != "GENERIC" {
			return nil
		}
		if entry.Status != "" && !strings.EqualFold(entry.Status, "DONE") {
			return nil
		}
		// Inspect only the metadata header block before the first blank line or "Command output:".
		header := entry.Content
		if idx := strings.Index(header, "\n\n"); idx >= 0 {
			header = header[:idx]
		}
		if idx := strings.Index(header, "Command output:"); idx >= 0 {
			header = header[:idx]
		}
		if strings.Contains(header, "Tool is running as a background task") {
			return nil
		}
		hasCreated := false
		hasCompleted := false
		exitCode := -1
		exitFound := false
		for _, rawLine := range strings.Split(header, "\n") {
			line := strings.TrimSpace(rawLine)
			if strings.HasPrefix(line, "Created At:") {
				hasCreated = true
			} else if strings.HasPrefix(line, "Completed At:") {
				hasCompleted = true
			} else if m := agyCommandExitedRe.FindStringSubmatch(line); m != nil && !exitFound {
				code, err := strconv.Atoi(m[1])
				if err == nil {
					exitCode = code
					exitFound = true
				}
			}
		}
		if !hasCreated || !hasCompleted || !exitFound {
			return nil
		}
		return map[string]any{
			"exit_code": float64(exitCode),
			"output":    entry.Content,
		}
	}
	return nil
}

func readLastAntigravityAssistantMessage(transcriptPath string) string {
	lines := readSafeTranscriptLines(transcriptPath)
	for i := len(lines) - 1; i >= 0; i-- {
		var entry struct {
			Type    string `json:"type"`
			Content string `json:"content"`
		}
		if json.Unmarshal(lines[i], &entry) != nil {
			continue
		}
		if entry.Type == "PLANNER_RESPONSE" && strings.TrimSpace(entry.Content) != "" {
			return strings.TrimSpace(entry.Content)
		}
	}
	return ""
}
