# megapowers CLI

Inspect project setup or add local checks for one host. This binary isn't
required for the [passive skills](https://github.com/lawzava/megapowers#install).
The following examples use a Go 1.25+ checkout, from the repository root.

## Inspect without installing

```bash
go run ./cmd/megapowers ready --repo .
go run ./cmd/megapowers doctor
```

`ready` looks for project files and configuration, not test results.
The legacy A-F score includes optional setup. Look at project signals and
local integration separately. `doctor` checks paths and configuration.
Read its warnings even on exit 0. `--json` includes `live_verified: false`.

### Strict mode

```bash
go run ./cmd/megapowers ready --repo . --strict
```

`ready --strict` exits 1 for project warnings, missing project signals
or an invalid blueprint. An absent blueprint and missing local integration
alone don't fail strict mode. Run your own tests separately.

## Preview setup

```bash
go run ./cmd/megapowers init --dry-run --harness codex --mode advisory
```

This previews a binary copy and user-level Codex hooks. Save your existing
settings before applying. `ask`, `advisory` and `block` have
[host-specific effects](https://github.com/lawzava/megapowers/blob/main/docs/harness-support.md#installation-diagnostics).
Don't use auto-detection for one host. For the Claude Code companion choose
`--binary-only` instead. For [OpenCode V2](../opencode-megapowers/README.md),
specify a trusted local package. Existing entries can be left unchanged.

Follow [apply, verify and recover](https://github.com/lawzava/megapowers/blob/main/docs/install.md#optional-local-checks).
Undo requires an explicit target. Preview it first:

```bash
go run ./cmd/megapowers init --undo --dry-run --harness codex
```

[Removal](https://github.com/lawzava/megapowers/blob/main/docs/install.md#remove-local-checks)
keeps the binary, custom entries and local history. Check each target even
after a failure. Earlier writes may have succeeded.

`scripts/build-release-artifacts.sh` builds release archives, platform
packages and the Homebrew formula. Check installed flags against your
release. Other subcommands: `enforce`, `scopecheck`, `blueprint`.
