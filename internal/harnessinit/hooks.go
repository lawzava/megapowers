package harnessinit

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path/filepath"
	"reflect"
	"slices"
	"strings"

	"github.com/lawzava/megapowers/internal/brand"
)

// Use the same event, matcher and handler shapes for setup and undo.
type hook struct {
	event, matcher, operation string
}

func hookPlan(host string) (string, string, []hook) {
	const edit = "edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content"
	switch host {
	case "claude":
		return ".claude/settings.json", "Claude Code", []hook{
			{"SessionStart", "", "session-start"},
			{"PreToolUse", "Bash", "pre-tool-use"},
			{"PreToolUse", "Edit|Write|MultiEdit", "bar-guard"},
			{"PostToolUse", "Edit|Write|MultiEdit|NotebookEdit|Bash", "post-tool-use"},
			{"PostToolUseFailure", "Bash", "post-tool-use"},
			{"Stop", "", "stop"},
			{"PostCompact", "", "post-compact"},
		}
	case "codex":
		return ".codex/hooks.json", "Codex CLI", []hook{
			{"PreToolUse", "Bash", "pre-tool-use"}, {"Stop", "", "stop"}, {"SessionStart", "", "session-start"},
		}
	case "cursor":
		return ".cursor/hooks.json", "Cursor", []hook{
			{"beforeShellExecution", "", "pre-tool-use"}, {"stop", "", "stop"},
		}
	default:
		return ".gemini/config/hooks.json", "Antigravity", []hook{
			{"SessionStart", "", "session-start"},
			{"PreToolUse", "run_command", "pre-tool-use"},
			{"PreToolUse", edit, "bar-guard"},
			{"PostToolUse", "run_command|" + edit, "post-tool-use"},
			{"Stop", "", "stop"},
		}
	}
}

func (h hook) handler(host, bin, mode string) map[string]any {
	if h.operation == "session-start" || h.operation == "post-compact" {
		mode = ""
	}
	if host == "codex" && mode == "ask" {
		mode = "block"
		if h.operation == "stop" {
			mode = "advisory"
		}
	}
	adapter := ""
	if host == "cursor" || host == "antigravity" {
		adapter = host
	}
	entry := map[string]any{"command": enforceCommand(bin, h.operation, mode, adapter)}
	if host != "cursor" {
		entry["type"] = "command"
		entry["timeout"] = json.Number("5")
	}
	return entry
}

func (h hook) grouped(host string) bool {
	return host != "cursor" && (host != "antigravity" || h.matcher != "")
}

func (h hook) prune(events map[string]any, host, bin string, upgrade bool, b brand.Meta) error {
	list, ok := events[h.event].([]any)
	if _, exists := events[h.event]; exists && !ok {
		return fmt.Errorf("expected array at %s", h.event)
	}
	var known []map[string]any
	for _, m := range []string{"block", "ask", "advisory"} {
		known = append(known, h.handler(host, bin, m))
		// Upgrade only the old bare command forms. Never use them for undo.
		if upgrade && (host == "claude" || host == "codex") {
			old := h.handler(host, b.CLI, m)
			delete(old, "timeout")
			known = append(known, old, map[string]any{"type": "command", "command": strings.Replace(old["command"].(string), b.CLI+" enforce", b.EnforceBinary, 1)})
		}
	}
	managed := func(item any) bool {
		for _, entry := range known {
			if reflect.DeepEqual(item, entry) {
				return true
			}
		}
		return false
	}
	before := len(list)
	if h.grouped(host) {
		list = slices.DeleteFunc(list, func(item any) bool {
			group, _ := item.(map[string]any)
			matcher, has := group["matcher"]
			if (has && matcher != h.matcher) || (!has && h.matcher != "") {
				return false
			}
			entries, _ := group["hooks"].([]any)
			kept := slices.DeleteFunc(entries, managed)
			if len(kept) == len(entries) {
				return false
			}
			group["hooks"] = kept
			return len(kept) == 0 && (len(group) == 1 || has && len(group) == 2)
		})
	} else {
		list = slices.DeleteFunc(list, managed)
	}
	if len(list) > 0 {
		events[h.event] = list
	} else if before > 0 {
		delete(events, h.event)
	}
	return nil
}

// A remaining handler can overlap our plan without being safe to remove.
func conflictingHook(v any, b brand.Meta) bool {
	switch x := v.(type) {
	case map[string]any:
		cmd, _ := x["command"].(string)
		return brand.IsManagedHookCommand(cmd, b) || conflictingHook(x["hooks"], b)
	case []any:
		return slices.ContainsFunc(x, func(item any) bool { return conflictingHook(item, b) })
	}
	return false
}

func installHooks(events map[string]any, plan []hook, host, bin, mode string) string {
	var commands []string
	for _, h := range plan {
		entry := h.handler(host, bin, mode)
		commands = append(commands, entry["command"].(string))
		if h.grouped(host) {
			entry = map[string]any{"hooks": []any{entry}}
			if h.matcher != "" {
				entry["matcher"] = h.matcher
			}
		}
		list, _ := events[h.event].([]any)
		events[h.event] = append(list, entry)
	}
	return brand.HookModes(commands)
}

func configureHooks(host string, opts Options, bin string, b brand.Meta) (string, string, error) {
	rel, label, plan := hookPlan(host)
	path := filepath.Join(opts.Home, rel)
	doc, err := readJSONMap(path)
	if err != nil {
		return "", "", err
	}
	before, _ := json.Marshal(doc)
	key := "hooks"
	if host == "antigravity" {
		key = b.Slug
	}
	events, ok := doc[key].(map[string]any)
	if _, exists := doc[key]; exists && !ok {
		return "", "", fmt.Errorf("expected object at %s in %s", key, path)
	}
	if events == nil {
		events = make(map[string]any)
	}
	companion := host == "claude" && len(opts.Harnesses) == 0 && brand.ClaudeCompanionEnabled(doc, b)
	remove := opts.Undo || companion
	hadEvents := len(events) > 0
	for _, h := range plan {
		if err := h.prune(events, host, bin, !opts.Undo, b); err != nil {
			return "", "", fmt.Errorf("%s: %w", path, err)
		}
	}
	var mode, note string
	conflicts := func(group map[string]any) bool {
		if opts.Undo {
			for _, handlers := range group {
				if conflictingHook(handlers, b) {
					return true
				}
			}
			return false
		}
		return slices.ContainsFunc(plan, func(h hook) bool { return conflictingHook(group[h.event], b) })
	}
	conflict := conflicts(events)
	if host == "antigravity" {
		for name, raw := range doc {
			group, _ := raw.(map[string]any)
			if name != key && (opts.Undo || group["enabled"] != false) && conflicts(group) {
				conflict = true
			}
		}
	}
	if opts.Undo {
		if conflict {
			note = "; warning: " + b.CLI + " handlers remain; review custom entries manually or retry --undo with the original --bin-dir"
		}
	} else {
		switch {
		case conflict:
			mode = "conflict"
			note = "; warning: review existing " + b.CLI + " handlers in " + path + " for custom settings or another --bin-dir before retrying"
			if !companion {
				return label + " hooks unchanged" + note, mode, nil
			}
		case companion:
			mode = "companion: " + brand.CompanionModes
		default:
			mode = installHooks(events, plan, host, bin, opts.Mode)
		}
		if host == "antigravity" && events["enabled"] == false || host == "claude" && doc["disableAllHooks"] == true {
			mode = "disabled"
		}
	}
	if len(events) > 0 {
		doc[key] = events
	} else if hadEvents {
		delete(doc, key)
	}
	if host == "cursor" && !remove {
		if _, ok := doc["version"]; !ok {
			doc["version"] = 1
		}
	}
	after, _ := json.Marshal(doc)
	if bytes.Equal(before, after) {
		if remove {
			return "no matching managed " + label + " hooks in " + path + note, mode, nil
		}
		return label + " hooks already up to date in " + path, mode, nil
	}
	verb := "configured"
	if remove {
		verb = "removed managed"
	}
	if opts.DryRun {
		verb = "would configure"
		if remove {
			verb = "would remove managed"
		}
	} else if err := writeJSONAtomic(path, doc); err != nil {
		return "", "", err
	}
	return fmt.Sprintf("%s %s hooks in %s (%s)", verb, label, path, bin) + note, mode, nil
}
