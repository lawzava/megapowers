package contracts

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRemovedSkillsAreRepositoryExtras(t *testing.T) {
	root := repoRoot(t)
	for _, name := range []string{"mcp-setup", "megapowers-doctor", "upgrading-megapowers"} {
		if _, err := os.Stat(filepath.Join(root, "plugins/megapowers/skills", name)); !os.IsNotExist(err) {
			t.Errorf("%s must not ship", name)
		}
		if _, err := os.Stat(filepath.Join(root, "extras/skills", name, "SKILL.md")); !os.IsNotExist(err) {
			t.Errorf("extras/skills/%s/SKILL.md must stay renamed to GUIDE.md so recursive skill installers only discover shipped skills", name)
		}
		body := normalized(read(t, root, "extras/skills/"+name+"/GUIDE.md"))
		for _, fact := range requiredSkillFacts[name] {
			requireContains(t, body, strings.ToLower(fact), name)
		}
		for _, text := range forbiddenSkillText[name] {
			requireAbsent(t, body, text, name)
		}
	}
}

func TestOnlyShippedPluginExposesSKILLMD(t *testing.T) {
	root := repoRoot(t)
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			switch entry.Name() {
			case ".git", ".megapowers", "node_modules":
				return filepath.SkipDir
			}
			return nil
		}
		if entry.Name() != "SKILL.md" {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		slash := filepath.ToSlash(rel)
		parts := strings.Split(slash, "/")
		if len(parts) != 5 || parts[0] != "plugins" || parts[1] != "megapowers" || parts[2] != "skills" || parts[4] != "SKILL.md" {
			t.Errorf("SKILL.md outside shipped plugin skills leaks into recursive installers (such as npx skills add): %s", slash)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
