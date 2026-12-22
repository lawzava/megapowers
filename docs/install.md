# Install megapowers

For skills alone, choose [Claude Code](#claude-code) or [Codex](#codex).
Then start a fresh session and [try a task](../README.md#try-it-without-a-checkout).
[Try without installing](#developing-this-repository) · [Tested versions](harness-support.md) ·
[Remove](#uninstall) · [Privacy](privacy.md) · [Optional local checks](#optional-local-checks)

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

Install the passive core plugin (`megapowers`, skills only) from the
attested `release` branch:

```bash
claude plugin marketplace add lawzava/megapowers@release
claude plugin install megapowers@megapowers
```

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

Install from the marketplace (tracks the attested `release` branch; see
[Developing this repository](#developing-this-repository) for isolated
`CODEX_HOME` testing):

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

For passive skills, use a copy/path install or HTTP skill catalog, not a plugin install.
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

## Other skill loaders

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
- **Antigravity (`agy`):** install the passive core from the checkout root with
  `agy plugin install ./plugins/megapowers` (or `npx skills add lawzava/megapowers`).

These are portability paths, not additional tested marketplace installs.

## Optional local checks

Skip this section for skills alone. The examples below use the **source
checkout**, not necessarily the latest released CLI. Check your version's
`go run ./cmd/megapowers init --help` first. Use a reviewed checkout root,
Go 1.25+ and a trusted shell.
Inspect without installing:

```bash
go run ./cmd/megapowers ready --repo .
go run ./cmd/megapowers doctor
```

`ready` reports project signals. Tests, builds and CI did not run. `doctor`
reports local configuration, **not** live hook delivery. Both can exit 0 with
warnings. See [strict mode](../packages/cli/README.md).

### Choose one Claude Code hook owner

For commands, a verifier and executable hooks, use the
[optional companion](../plugins/megapowers-factory/README.md). Check for
existing Claude hooks at every scope first. [Undo standalone hooks](#remove-local-checks)
before switching. Preview the binary copy:

```bash
go run ./cmd/megapowers init --binary-only --dry-run
```

If the destination is right, install the binary, then the companion alongside
the core at the same scope. The copy can replace a prior binary. It neither
edits hook settings nor puts `megapowers` on PATH.

```bash
go run ./cmd/megapowers init --binary-only
"$HOME/.config/megapowers/bin/megapowers" doctor
claude plugin install megapowers-factory@megapowers
claude plugin list --json
```

Restart Claude Code. Check the resolved binary and session-start output.
If missing, the wrapper warns at session start but otherwise skips checks.
Run `/ready` in a disposable project and compare its output with the direct
CLI. This tests that command, not every hook.

### Standalone hooks instead

These are **user-level** changes, not scoped to the current project.
Review your config and save a private backup. Select one host and preview
both the binary copy and the settings change. Example for Codex:

```bash
go run ./cmd/megapowers init --harness codex --mode advisory --dry-run
```

If the paths and mode are correct, apply the same selection:

```bash
go run ./cmd/megapowers init --harness codex --mode advisory
"$HOME/.config/megapowers/bin/megapowers" doctor
```

`advisory` requests warnings, `block` can deny matched actions and `ask`
requests confirmation **where supported**. Without `--mode`, Codex uses a
blocking Bash pre-check and advisory Stop, not Claude's confirmation mode.
See [host differences and paths](harness-support.md#installation-diagnostics).
Don't use bare `init` for a single host: it can update several detected
hosts and prune standalone Claude hooks when the companion is enabled.

**OpenCode V2:** follow the [checkout registration and undo](../packages/opencode-megapowers/README.md).
Use `--harness opencode --opencode-package` with an absolute package directory.
Keep that checkout available. Registration is separate from the passive catalog.
Don't add a second entry to repair a disabled, custom or unresolved one.

**After setup:** Adding `--json` to the same scoped `init` command emits an
action report even on partial failure. Add `--json` to the original command,
not a second run. Read each reported step and compare the actual files with
your backup. Restart the host. Check the host event log for one invocation
on a harmless supported action. Treat absent evidence as unverified. A
successful exit can include skipped hosts. Writes are sequential, not a
transaction: if a later step fails, keep the output, inspect earlier writes,
fix the reported problem and preview the same selection again, or undo only
the completed changes. For an interrupted OpenCode registration, retry with
the same package path and mode so the ownership receipt matches.

## Developing this repository

The checkout exposes no skills of its own. To try source changes, load the
plugin from the checkout for one session or use an isolated home.

Claude Code:

```bash
claude --plugin-dir plugins/megapowers
```

Codex, with a separate `CODEX_HOME` so the release install stays untouched:

```bash
(
  set -e
  CODEX_HOME=$(mktemp -d "${TMPDIR:-/tmp}/codex-megapowers.XXXXXXXX")
  export CODEX_HOME
  printf 'Isolated Codex home: %s\n' "$CODEX_HOME"
  codex plugin marketplace add "$PWD"
  codex plugin add megapowers@megapowers
)
```

The local marketplace is `.agents/plugins/marketplace.json`. The new home
needs its own login. Use `CODEX_HOME=/path/printed/above codex login` and
`CODEX_HOME=/path/printed/above codex` with the printed directory.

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

Updating skills doesn't update a separately copied binary or a checkout
used by OpenCode. Review those sources separately, preview the original
`init` selection with `--dry-run`, then reapply if approved. Recheck
registrations and mode after restarting. Existing OpenCode options are
preserved, not rewritten to match new flags.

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

After upgrading from v0.45.x and closing old sessions, check whether you
still need the old runner cache under `<user cache dir>/megapowers-hooks`.
Remove only obsolete trust entries for that runner, not current Codex hooks.

Restart before expecting new guidance. Do not delete an older cache while a
live session may still use it. A pinned local checkout changes only when you
deliberately replace or update that checkout.

### Upgrade an existing receipt installation

If `doctor` reports `missing PostToolUseFailure`, an earlier passing command
can hide a failed rerun. Upgrade the binary first. For hooks managed by
`init`, preview with your original mode and binary directory. For example:

```bash
megapowers init --harness claude --mode ask --dry-run
```

Check the destination, rerun without `--dry-run`, then restart the host.
For the factory plugin, update that plugin and its binary instead. Do not
install a second set of hooks. For manually copied hooks, merge the new
`PostToolUseFailure` entry from [the template](../extras/enforcement/claude/hooks.json).

Check runtime delivery separately in a disposable repository. In a fresh
session, edit a tracked source file, run a passing check, then rerun the
same check with a failing result. Inspect the host's hook log for the
failure event and the subsequent Stop response to a completion claim.
Claude's default mode returns context, not a hard block. Codex has a
dirty-tree fallback without command receipts. The OpenCode package posts
an idle note only if the host supplies the final assistant message.
Missing events mean runtime verification is incomplete.

## Uninstall

Remove the [optional checks](#remove-local-checks) first if installed.
Match the original install scope. Remove the marketplace only if nothing
else relies on it. Claude Code:

```bash
claude plugin uninstall megapowers@megapowers
claude plugin marketplace remove megapowers
```

Codex:

```bash
codex plugin remove megapowers@megapowers
codex plugin marketplace remove megapowers
```

For OpenCode skills remove only the catalog URL or directory you added.
For copies, remove only those copied skills or use the original installer's
removal flow. Deselect manual output styles before removing your copy.
Restart and check registration again. Removal doesn't erase
[local history](privacy.md#local-records).

### Remove local checks

For the Claude Code companion, disable it in the plugin manager or remove
it **before** uninstalling the core:

```bash
claude plugin uninstall megapowers-factory@megapowers
```

For standalone hooks, preview one explicit host at a time. Use the same
home and binary directory as installation. Example:

```bash
"$HOME/.config/megapowers/bin/megapowers" init --undo --harness codex --dry-run
```

Check the target against your backup. If correct:

```bash
"$HOME/.config/megapowers/bin/megapowers" init --undo --harness codex
"$HOME/.config/megapowers/bin/megapowers" doctor
```

Undo targets recognized entries, not a full settings restore. Inspect the
[host files](harness-support.md#installation-diagnostics). For edited or
manual entries compare the exact executable, event, matcher and options
against the backup. Remove only your own entries, not entire event groups
or files. OpenCode undo needs one unchanged matching entry and receipt.
If ambiguous, follow [manual recovery](../packages/opencode-megapowers/README.md).

Restart and verify the host no longer invokes those checks. Undo leaves the
binary in place. Only after checking all hosts and overrides, remove your
own copy of `~/.config/megapowers/bin/megapowers` or use the package
manager that installed it. Don't delete the enclosing config directory.

## Validate a checkout

```bash
scripts/validate.sh
(
  set -e
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/mp-evals.XXXXXXXX")
  bash evals/run-all.sh --json "$scratch/results.jsonl"
  go run evals/score.go --strict "$scratch/results.jsonl"
)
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
