package harnessinit

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"

	"github.com/lawzava/megapowers/internal/brand"
)

func configureOpenCode(opts Options, b brand.Meta) (string, string, error) {
	path := filepath.Join(opts.Home, ".config", "opencode", "opencode.json")
	doc, err := readJSONMap(path)
	if err != nil {
		return "", "", err
	}
	for _, key := range []string{"plugin", "plugins"} {
		if val, exists := doc[key]; exists {
			if _, ok := val.([]any); !ok {
				return "", "", fmt.Errorf("expected array at %s in %s", key, path)
			}
		}
	}
	plugins, _ := doc["plugins"].([]any)
	receipt := filepath.Join(brand.ConfigDir(opts.Home), "init-opencode.json")
	if opts.Undo {
		return undoOpenCode(path, receipt, doc, plugins, opts.DryRun)
	}
	s := brand.InspectOpenCode(doc, b)
	switch {
	case s.NPM && s.Disabled:
		return "kept disabled registration; " + brand.OpenCodeNPMHint(path, b), "disabled", nil
	case s.Disabled:
		return "kept disabled OpenCode registration in " + path, "disabled", nil
	case s.Invalid:
		return "review duplicate OpenCode registrations or invalid options in " + path + "; left unchanged", "unknown", nil
	case s.NPM:
		return brand.OpenCodeNPMHint(path, b), "unknown", nil
	case s.Registered:
		return "already registered in " + path + "; options unchanged", s.Mode, nil
	case brand.OpenCodeLocalPluginPath(opts.Home, b) != "":
		return "kept existing OpenCode autoload; no registration added", "autoload (mode unknown)", nil
	case s.Legacy:
		return "review existing OpenCode wrapper or missing package in " + path + " before using --opencode-package", "unknown", nil
	case opts.OpenCodePackage == "":
		if _, err := os.Lstat(receipt); err == nil {
			return "skipped OpenCode; " + receiptRecovery(path, receipt), "not configured", nil
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", "", err
		}
		return "skipped OpenCode; pass --harness opencode --opencode-package /absolute/path/to/packages/" + b.OpenCodePackage, "not configured", nil
	}
	entry := map[string]any{"package": opts.OpenCodePackage, "options": map[string]any{"mode": opts.Mode}}
	description := opts.OpenCodePackage + " in " + path + " (ownership receipt: " + receipt + ")"
	// Do not follow a symlink or replace a file we do not own. An interrupted
	// write can leave this receipt without a registration; allow an exact retry.
	create := false
	if info, err := os.Lstat(receipt); errors.Is(err, os.ErrNotExist) {
		create = true
	} else if err != nil {
		return "", "", err
	} else if !info.Mode().IsRegular() {
		return "", "", fmt.Errorf("expected a regular ownership receipt at %s", receipt)
	} else if prior, err := readJSONMap(receipt); err != nil || !reflect.DeepEqual(prior, entry) {
		return "", "", fmt.Errorf("refusing to overwrite existing receipt; %s", receiptRecovery(path, receipt))
	}
	if opts.DryRun {
		return "would register " + description, opts.Mode, nil
	}
	if create {
		if err := os.MkdirAll(filepath.Dir(receipt), 0755); err != nil {
			return "", "", err
		}
		f, err := os.OpenFile(receipt, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return "", "", err
		}
		writeErr := json.NewEncoder(f).Encode(entry)
		if err := errors.Join(writeErr, f.Close()); err != nil {
			return "", "", err
		}
	}
	doc["plugins"] = append(plugins, entry)
	if err := writeJSONAtomic(path, doc); err != nil {
		retry := fmt.Sprintf("%s init --harness opencode --opencode-package %s --mode %s --home %s",
			b.CLI, quoteCommandPath(opts.OpenCodePackage), opts.Mode, quoteCommandPath(opts.Home))
		if opts.BinDir != "" {
			retry += " --bin-dir " + quoteCommandPath(opts.BinDir)
		}
		if opts.SourceBin != "" {
			retry += " --source-bin " + quoteCommandPath(opts.SourceBin)
		}
		return "", "", fmt.Errorf("OpenCode registration failed: %w; kept receipt %s; fix the write error and retry from the same directory: %s", err, receipt, retry)
	}
	return "registered " + description, opts.Mode, nil
}

func receiptRecovery(path, receipt string) string {
	return "compare " + receipt + " with " + path + "; to uninstall, manually remove only the edited entry after verifying it matches your installation; only if the registration is gone, move the orphan receipt aside as a backup and retry init"
}

// Generated OpenCode entries look exactly like hand-written settings. Require
// our receipt AND a single unchanged entry. Never infer ownership from a name.
func undoOpenCode(path, receipt string, doc map[string]any, plugins []any, dry bool) (string, string, error) {
	info, err := os.Lstat(receipt)
	if errors.Is(err, os.ErrNotExist) {
		return "no unchanged managed OpenCode registration in " + path + "; retained user entries and autoloads", "", nil
	}
	if err != nil {
		return "", "", err
	}
	if !info.Mode().IsRegular() {
		return "", "", fmt.Errorf("expected a regular ownership receipt at %s", receipt)
	}
	entry, err := readJSONMap(receipt)
	if err != nil {
		return "", "", err
	}
	pkg, _ := entry["package"].(string)
	options, _ := entry["options"].(map[string]any)
	mode, _ := options["mode"].(string)
	idx := -1
	if filepath.IsAbs(pkg) && len(entry) == 2 && len(options) == 1 && slices.Contains([]string{"ask", "block", "advisory"}, mode) {
		for i, item := range plugins {
			if reflect.DeepEqual(item, entry) {
				if idx >= 0 {
					return "kept ambiguous duplicate OpenCode entries in " + path, "", nil
				}
				idx = i
			}
		}
	}
	if idx < 0 {
		return "retained OpenCode entries and receipt; " + receiptRecovery(path, receipt), "", nil
	}
	if dry {
		return "would remove managed " + pkg + " from " + path + " and receipt " + receipt, "", nil
	}
	doc["plugins"] = slices.Delete(plugins, idx, idx+1)
	if err := writeJSONAtomic(path, doc); err != nil {
		return "", "", err
	}
	if err := os.Remove(receipt); err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", "", fmt.Errorf("removed managed registration from %s but could not remove receipt: %w", path, err)
	}
	return "removed managed " + pkg + " from " + path, "", nil
}
