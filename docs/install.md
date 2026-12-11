# Install megapowers

megapowers supports current Claude Code and Codex. Install it through one
channel per harness so each skill registers once. Register the marketplace at
the `release` branch: that branch only fast-forwards to signed release tags, so
the automatic marketplace refresh that both harnesses run never installs
unreleased `main`.

## Requirements

- A current Claude Code or Codex CLI, already authenticated.
- Git, for marketplace snapshots.
- No Go runtime is needed for the shipped skill guidance. Repository-only
  helpers in `extras/` need Go 1.25 or newer.

Global instruction templates, session-mining guidance, and the learning loop
are repository-only [extras](../extras/README.md#instruction-references-and-templates),
not installed plugin content.

## Claude Code

> **Pre-release note:** The `release` branch currently points to `v0.60.0`
> (14 skills, before `megapowers-factory`). To try the 22-skill checkout and
> `megapowers-factory` now, launch with:
> `claude --plugin-dir plugins/megapowers --plugin-dir plugins/megapowers-factory`

Post-release marketplace install of the passive core plugin (`megapowers`,
22 skills, zero code):

```bash
claude plugin marketplace add lawzava/megapowers@release
claude plugin install megapowers@megapowers
```

Optional (post-release): install the active software-factory companion
(`megapowers-factory`, which depends on `megapowers`) for deterministic hooks,
`/ready`, `/factory`, `/verify`, `/sync`, `/review`, and the read-only
`verifier` subagent:

```bash
claude plugin install megapowers-factory@megapowers
```

Bootstrap the enforcement binary for `megapowers-factory` (whose hooks run in
`--ask` mode by default: `PreToolUse` requests confirmation on shell/edit
guards, `Stop` emits advisory `additionalContext` on dirty code lacking a fresh
passing verification check, and `SessionStart`/`PostCompact` emit the 3-line
factual anchor; standalone `megapowers init` supports `--mode ask`,
`--mode block` for hard blocking, and `--mode advisory` for advisory context
only):

- **Fresh setup (no prior standalone Claude hooks):**
  ```bash
  go build -o ~/.config/megapowers/bin/megapowers ./cmd/megapowers
  ~/.config/megapowers/bin/megapowers init --binary-only
  ```
- **Migrating from prior standalone `megapowers init` Claude hooks:** if
  `megapowers-factory` is enabled in user-level `~/.claude/settings.json` and
  you want auto-configuration across detected harnesses, run
  `~/.config/megapowers/bin/megapowers init` (without `--harness claude`) to
  prune the 6 duplicate managed Claude hook pairs automatically (note: auto
  `init` also configures any other detected harnesses on the machine;
  `--binary-only` alone does not remove previously wired hooks). If the
  companion is enabled only at project/local scope, or you do not want other
  harnesses touched, remove the standalone managed Claude hook entries from
  `~/.claude/settings.json` manually and run `--binary-only`.

Verify registration:

```bash
claude plugin list --json
```

Start a fresh session. Ask Claude Code to load `humanizing-prose` and summarize
its preservation rules. This checks that the skill is discovered and fully
loaded; it says nothing about broader behavior.

The plugin ships no output style. For the optional manual Claude Code style,
copy `extras/output-styles/megapowers.md` from a checkout into
`~/.claude/output-styles/`, then select `Megapowers`. See
[extras](../extras/README.md#output-style) for commands. Replace any old
`megapowers:Megapowers` setting; that plugin-qualified style is no longer shipped.

For a project-scoped install, add `--scope project` to both marketplace and
install commands. For a local user-only install, use `--scope local`.

## Codex

> **Pre-release note:** The `release` branch currently serves `v0.60.0` (14
> skills). To try the 22-skill checkout today, use the local `CODEX_HOME`
> commands in [Developing this repository](#developing-this-repository).

Post-release marketplace install (tracks the attested `release` branch):

```bash
codex plugin marketplace add lawzava/megapowers --ref release
codex plugin add megapowers@megapowers
```

Verify registration:

```bash
codex plugin marketplace list --json
codex plugin list --json
```

Start a fresh session. Ask Codex to load `humanizing-prose` and summarize its
preservation rules. This checks skill discovery. The plugin does not apply a
session-wide Codex output style.

## OpenCode

OpenCode uses a copy/path install or HTTP skill catalog, not a plugin install.
The primary route is the release catalog. Add it to the `skills` array in
`opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "skills": [
    "https://raw.githubusercontent.com/lawzava/megapowers/release/plugins/megapowers/skills/"
  ]
}
```

Updates arrive when the `release` branch moves. Each catalog entry uses the
plugin version so changed releases refresh OpenCode's cached skill files.

Alternatives:

- Point the same array at a checkout's `plugins/megapowers/skills` directory,
  for example `"/path/to/megapowers/plugins/megapowers/skills"`.
  Absolute paths are used as written; relative paths resolve from the active
  OpenCode working directory, not the config file.
- Copy skills with `npx skills add lawzava/megapowers -a opencode`.

Use one route to avoid duplicate skill IDs. These routes load skill text and
supporting files, not the repository-only Claude Code output style. The
[OpenCode skills documentation](https://opencode.ai/docs/skills/) defines the
`skills` array and HTTP catalog format.

## Agent Plugins 1.0, `skills.sh`, Claude.ai/Cowork, and Antigravity

- **Agent Plugins 1.0:** `plugins/megapowers/plugin.json` follows the closed
  [Agent Plugins 1.0 schema](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json)
  alongside `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json`.
- **`skills.sh` (`npx skills add`):** only the shipped skills under
  `plugins/megapowers/skills/` use `SKILL.md` (repository-only guides in
  `extras/skills/` use `GUIDE.md`), so `npx skills add lawzava/megapowers`
  discovers the shipped catalog cleanly.
- **Claude.ai / Cowork:** install from the Anthropic Plugin Directory once
  external submission is accepted (pending acceptance), or copy
  `plugins/megapowers/skills/` manually for non-CLI workspaces (`safe-effects`,
  `evidence-research`, `work-sync`, `humanizing-prose`, `design-and-plan`,
  `grill-me`, `decision-and-strategy`, `meeting-and-stakeholder-ops`, and
  `incident-and-triage` are authored for shell-free use; live Cowork runtime
  behavior remains unverified until tested in Cowork, and Cowork has no Tier 2
  enforcement adapter).
- **Cursor and unified CLI (`cmd/megapowers`):** build the single-binary CLI
  from this checkout (`go build -o ~/.config/megapowers/bin/megapowers ./cmd/megapowers`).
  If `megapowers-factory` is not installed, run
  `~/.config/megapowers/bin/megapowers init --harness claude,codex,cursor`.
  If `megapowers-factory` already owns Claude Code hooks, omit `claude`
  (`--harness codex,cursor`) so Claude hooks are not registered twice. Run
  `~/.config/megapowers/bin/megapowers ready --repo .` to grade any repository
  across 8 factory pillars and `~/.config/megapowers/bin/megapowers doctor` to
  audit local setup. See [packages/cli/README.md](../packages/cli/README.md).
- **OpenCode V2 deterministic plugin:** see
  [packages/opencode-megapowers/README.md](../packages/opencode-megapowers/README.md)
  for checkout-local plugin registration with shell/bypass guards, bar-guard,
  session receipts, runaway loop protection, and compaction anchoring.
- **Antigravity (`agy`):** register `plugins/megapowers/skills/` as a local
  skill source or install via `npx skills add lawzava/megapowers`. Configure
  local hooks or subagent bindings outside the passive plugin.
- **Optional deterministic enforcement:** the shipped core plugin stays 100%
  passive and code-free. Opt-in hooks and adapters live in `cmd/megapowers`,
  `plugins/megapowers-factory`, `packages/opencode-megapowers`, and
  [extras/enforcement/](../extras/enforcement/README.md).

## Developing this repository

The checkout exposes no skills of its own. To try source changes, load the
plugin from the checkout for one session or use an isolated home.

Claude Code:

```bash
claude --plugin-dir plugins/megapowers
```

Codex, with a separate `CODEX_HOME` so the release install stays untouched:

```bash
export CODEX_HOME="$TMPDIR/codex-megapowers-dev"
codex plugin marketplace add "$PWD"
codex plugin add megapowers@megapowers
```

The local marketplace is `.agents/plugins/marketplace.json`. The new home
needs its own `codex login`.

Regenerate the OpenCode catalog after changing shipped files or versions:

```bash
go run ./scripts/cmd/maintainer opencode-index
```

The generator lists every nonhidden file within each shipped skill directory.
The validator rejects stale catalog entries. Each entry uses the plugin
version; bump it before publishing changed skill files.

## Directory edition

The directory edition is a skills-only ZIP for the OpenAI Plugins
Directory, shared by ChatGPT and Codex. It is generated from
`plugins/megapowers`; the plugin installed from the marketplace is unchanged.

```bash
go run ./scripts/cmd/maintainer directory-edition --out "$TMPDIR/megapowers-directory"
```

The command writes `megapowers-<version>.zip` and prints its size and sha256.
The same input gives the same bytes. `--check` builds and validates without
keeping the output, and `scripts/validate.sh` runs it.

The edition ships skill text and supporting passive files, an icon, and a
`.codex-plugin/plugin.json` for the directory listing. It omits the Claude Code
manifest, the source README, and the root skill catalogs. The output style is
repository-only and absent from both editions.

Each packaged `SKILL.md` ends with one line that ranks explicit user
instructions above skill guidance. Manual procedures use normal agent tools;
no executable helper code ships in either edition.

Submission to the directory is a manual step in the OpenAI portal.

## Pin a release

A local immutable checkout makes the selected source explicit for either
harness. Replace `vX.Y.Z` with a reviewed published tag; do not run the
placeholder literally.

```bash
release_tag=vX.Y.Z
git clone --branch "$release_tag" --depth 1 \
  https://github.com/lawzava/megapowers.git "megapowers-$release_tag"
```

Pass that checkout path instead of `lawzava/megapowers@release` (Claude) or
`lawzava/megapowers --ref release` (Codex) to the marketplace add command.
Check the selected commit before trusting it:

```bash
git -C "megapowers-$release_tag" rev-parse HEAD
git -C "megapowers-$release_tag" status --short
```

## Update

The repository-only [upgrade guide](../extras/skills/upgrading-megapowers/GUIDE.md)
can guide an agent-driven update; it is not installed with the plugin. It
inventories the installed version, enabled state, source, scope, pins, local edits, duplicates,
and active caches before asking once for the exact writes. A current install is
a valid no-op. Keep the channel already in use, and read
[CHANGELOG.md](../CHANGELOG.md) before changing it.

The exact per-harness refresh and registration commands, the `HEAD` comparison
against the approved release tag, and the runtime markers to ignore are in the
skill's
[channels reference](../extras/skills/upgrading-megapowers/references/channels.md).
Two rules from it apply to any manual update:

- A registration without a ref tracks `main` and receives unreleased commits.
  If the marketplace list shows no ref, re-register with `--ref release`
  (Codex) or `@release` (Claude).
- After a marketplace refresh, require the reported `HEAD` to equal the
  approved release commit before registering the new snapshot.

After upgrading from v0.45.x and closing old sessions, the compiled runner cache under `<user cache dir>/megapowers-hooks` and Codex hook-trust entries are unused and safe to delete.

Restart before expecting new guidance. Do not delete an older cache while a
live session may still use it. A pinned local checkout changes only when you
deliberately replace or update that checkout.

## Uninstall

Claude Code:

```bash
claude plugin uninstall megapowers@megapowers
claude plugin marketplace remove megapowers
```

Codex:

```bash
codex plugin remove megapowers@megapowers
codex plugin marketplace remove megapowers
```

The `autonomous-run` skill may create ignored `.megapowers/run/<id>/` state in a
project. Plugin removal does not delete that project history.

## Validate a checkout

```bash
scripts/validate.sh
bash evals/run-all.sh --json results.jsonl
claude plugin validate --strict .claude-plugin/marketplace.json
claude plugin validate --strict plugins/megapowers
claude plugin validate --strict plugins/megapowers-factory
```

These checks validate structure and deterministic regressions. They do not
measure agent behavior. Optional behavioral studies are described in
[advanced/evals.md](./advanced/evals.md).

## Diagnose an install

Use the registration commands above, inspect the selected version and source,
and ask the agent to load `humanizing-prose` and summarize it. For OpenCode,
check the skill source and ID using its linked skills documentation.

Optional local doctor diagnostics are in [extras/](../extras/README.md), not
the shipped plugin. Read [SECURITY.md](../SECURITY.md) before running helpers.
