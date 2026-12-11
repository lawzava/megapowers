// Package brand provides the centralized brand metadata embedded from
// brand.json so all CLI commands, hooks, and installers stay brand-parameterized.
package brand

import (
	_ "embed"
	"encoding/json"
	"path/filepath"
	"runtime"
	"sync"
)

//go:embed brand.json
var rawBrandJSON []byte

// Meta holds the centralized brand identifiers.
type Meta struct {
	Slug            string `json:"slug"`
	DisplayName     string `json:"display_name"`
	CLI             string `json:"cli"`
	EnforceBinary   string `json:"enforce_binary"`
	NPMPackage      string `json:"npm_package"`
	OpenCodePackage string `json:"opencode_package"`
	CompanionPlugin string `json:"companion_plugin"`
	Repo            string `json:"repo"`
	Homepage        string `json:"homepage"`
}

var (
	once    sync.Once
	current Meta
)

// Current returns the embedded brand metadata.
func Current() Meta {
	once.Do(func() {
		if err := json.Unmarshal(rawBrandJSON, &current); err != nil {
			panic("brand: invalid embedded brand.json: " + err.Error())
		}
	})
	return current
}

// ConfigDir returns ~/.config/<slug> under the supplied home directory.
func ConfigDir(home string) string {
	return filepath.Join(home, ".config", Current().Slug)
}

// BinDir returns ~/.config/<slug>/bin under the supplied home directory.
func BinDir(home string) string {
	return filepath.Join(ConfigDir(home), "bin")
}

// CLIBinaryPath returns the absolute installed path of the unified CLI binary.
func CLIBinaryPath(home string) string {
	name := Current().CLI
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return filepath.Join(BinDir(home), name)
}
