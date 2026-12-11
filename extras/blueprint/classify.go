// Command classify validates a portable blueprint.json and assigns a risk tier
// to a diff. It delegates to internal/blueprint so standalone invocations and
// the unified megapowers CLI execute identical rules.
package main

import (
	"os"

	"github.com/lawzava/megapowers/internal/blueprint"
)

func main() {
	os.Exit(blueprint.Run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}
