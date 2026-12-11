# megapowers CLI

Unified single-binary CLI for setting up and verifying Megapowers across Claude Code, Codex CLI, OpenCode, Cursor, and Antigravity.

## Install

Build from this checkout (available now before tagged releases), targeting CLI harnesses explicitly so OpenCode does not register the unpublished npm package name:

```bash
go build -o ~/.config/megapowers/bin/megapowers ./cmd/megapowers
~/.config/megapowers/bin/megapowers init --harness claude,codex,cursor,antigravity
```

If you already installed the `megapowers-factory` companion plugin in Claude Code, omit `claude` (`--harness codex,cursor`, or `--binary-only` for Claude-only setups) so hooks are not registered twice.

For checkout-local OpenCode plugin registration prior to npm publication, follow [packages/opencode-megapowers/README.md](../opencode-megapowers/README.md).

Release artifacts (`archives/`, `npm/cli-*` platform packages, and rendered Homebrew formula) are built by `scripts/build-release-artifacts.sh`. Once published to npm, `npx megapowers init` provides the same entrypoint without a local Go toolchain.

Subcommands: `init`, `doctor`, `enforce`, `scopecheck`, `blueprint`, `ready`.
