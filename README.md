<p align="center">
  <img src="plugins/megapowers/.claude-plugin/icon.svg" width="96" height="96" alt="megapowers logo">
</p>

<h1 align="center">megapowers</h1>

<p align="center">
  Turn coding and business agents into a disciplined software factory.<br>
  One 100% passive core plugin (22 skills for Claude Code, Claude.ai/Cowork, Codex, OpenCode, and Agent Skills harnesses) plus opt-in deterministic enforcement for Claude Code, Codex, OpenCode, and Cursor.
</p>

<p align="center">
  <a href="https://github.com/lawzava/megapowers/actions/workflows/ci.yml"><img src="https://github.com/lawzava/megapowers/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/lawzava/megapowers/tags"><img src="https://img.shields.io/github/v/tag/lawzava/megapowers?label=release" alt="Latest tag"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/lawzava/megapowers" alt="License"></a>
</p>

<p align="center">
  <a href="#30-second-demo">30-second demo</a> ·
  <a href="#install">Install</a> ·
  <a href="#two-tier-architecture">Architecture</a> ·
  <a href="#skills">22 Skills</a> ·
  <a href="#context-cost">Context Cost</a> ·
  <a href="#results">Results</a> ·
  <a href="#documentation">Docs</a>
</p>

AI agents move fast, but without guardrails they skip steps: edit before finding
the root cause, claim "done" on stale test runs, weaken lint rules under
pressure, or mutate external systems without confirmation.

**megapowers** solves this in two clean layers so you only install what you
need:

1. **Tier 1: One passive core plugin (`plugins/megapowers`)** with 22 task
   skills spanning software engineering, autonomous factory hygiene, and
   zero-shell business operations. Zero executable code, zero hooks, and zero
   MCP entries for Claude Code and Codex, plus Claude.ai/Cowork, OpenCode,
   Agent Plugins 1.0, `skills.sh`, and Antigravity.
2. **Tier 2: Opt-in deterministic enforcement** via the unified Go CLI
   (`megapowers init`, `doctor`, `enforce`, `scopecheck`, `blueprint`, `ready`),
   the optional Claude Code companion plugin (`megapowers-factory`), and the
   standalone OpenCode V2 plugin (`opencode-megapowers`). Claude.ai/Cowork uses
   Tier 1 passive skills only and has no Tier 2 enforcement adapter.

Your repository's own instructions, tools, and permissions always come first.

## 30-second demo

Grade any repository across 8 software-factory pillars (Agent Map, Delivery
Blueprint, Arch & Lint Boundaries, Deterministic Gates, CI & Security Hygiene,
Automated Test Suite, Enforcement Guardrails, and Git & Worktree Readiness):

```bash
go run ./cmd/megapowers ready --repo .
```

Illustrative output on a clean checkout of this repository with no local hooks
installed yet:

```text
Megapowers Factory Readiness: Grade B (88/100)
Repository: /path/to/megapowers

  [PASS] Agent Map                AGENTS.md present (86 lines, concise)
  [PASS] Delivery Blueprint       blueprint.json valid (Tier 2 > Tier 1 > Tier 0, bar-guard enforced)
  [PASS] Arch & Lint Boundaries   found .archlint.json, scripts/validate.sh
  [PASS] Deterministic Gates      entrypoints: scripts/validate.sh, go.mod
  [PASS] CI & Security Hygiene    CI workflow and .gitignore present
  [PASS] Automated Test Suite     automated tests detected (e.g. cmd/megapowers/main_test.go)
  [FAIL] Enforcement Guardrails   no local enforcement binary or harness hooks detected
         fix: Run `megapowers init` to install hooks for Claude Code, Codex, OpenCode, or Cursor.
  [PASS] Git & Worktree Readiness Git worktree ready with committed HEAD
```

Once tagged releases publish to npm and Homebrew, run `npx megapowers ready` or
`brew install lawzava/tap/megapowers && megapowers ready` without a local Go
toolchain.

## Two-tier architecture

| Layer | Package | What it installs | Runtime needed |
|---|---|---|---|
| **Tier 1 (Passive Core)** | `plugins/megapowers` | 22 skills (145 to 154 char descriptions), `catalog.json`, OpenCode `index.json`, Claude/Codex/Agent Plugins 1.0 manifests. No code, hooks, or MCPs. | None |
| **Tier 2 (Unified CLI)** | `cmd/megapowers` (`packages/cli`, Homebrew) | Single binary: `init`, `doctor`, `enforce` (Claude Code, Codex, Cursor), `scopecheck`, `blueprint`, `ready`. | Single native binary |
| **Tier 2 (Claude Companion)** | `plugins/megapowers-factory` | Graceful hooks (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, `PostCompact`), 5 slash commands (`/ready`, `/factory`, `/verify`, `/sync`, `/review`), and read-only `verifier` subagent. | Optional `megapowers` binary |
| **Tier 2 (OpenCode V2)** | `packages/opencode-megapowers` | Zero-dependency ESM plugin: shell/bypass guards, bar-guard, session receipts, runaway loop guard, compaction anchor, auto skill catalog. | Node >= 20 |

## What changes when it is installed

| You ask | What the agent does |
|---|---|
| "Audit how agent-ready this repo is" | `repo-readiness`: scores 8 factory pillars A to F and proposes the smallest fixes |
| "Why is this test flaky?" | `systematic-debugging`: finds the root cause before editing anything |
| "Add rate limiting to the API" | `test-first-implementation`: writes a failing test, observes it fail, then makes it pass |
| "Design POST /v1/payouts and the schema migration" | `api-and-data-contracts`: locks wire format, error codes, idempotency, and expand-contract steps |
| "Commit this and open a PR" | `verify-and-finish`: re-runs fresh checks and reports what actually passed |
| "Deploy to production" | `safe-effects`: confirms exact target, effect, and scope, then verifies live readback |
| "Get a second opinion on this auth change" | `independent-review`: guides review by another available model under your reviewer rules |
| "Turn these meeting notes into actions and a recap" | `meeting-and-stakeholder-ops`: builds decision log, owner/due-date table, and read-only draft |

Skills guide the agent; they do not force it ([how often they load](#results)).
Add Tier 2 enforcement when you want deterministic local checks:

- **Claude Code (`megapowers-factory` or `megapowers init`):**
  - Default `ask` mode (`megapowers-factory` hooks and `megapowers init --mode ask`):
    `PreToolUse` requests confirmation (`ask`) for hook/signing bypass flags,
    foreground `sleep`, bar-guard edit weakening, and unapproved
    external/destructive shell commands; `Stop` emits advisory
    `additionalContext` when dirty code lacks fresh passing verification (test,
    lint, build, or blueprint gate).
  - Strict `block` mode (standalone `megapowers init --mode block`):
    `PreToolUse` denies (`deny`) those guards and `Stop` blocks completion
    (`decision: "block"`).
  - `advisory` mode (`megapowers init --mode advisory`): emits advisory
    context only.
  - In all modes, `SessionStart` and `PostCompact` inject a 3-line factual
    boundary anchor via `additionalContext`.
- **Codex CLI and Cursor (`megapowers init`):** wire `megapowers enforce` into
  their native hook protocols (`--harness codex` / `--harness cursor`) using
  the selected `--mode` (`ask`, `block`, or `advisory`).
- **OpenCode (`opencode-megapowers`):** escalates (`ask`) or blocks (`block`)
  shell/edit guards via `permission.evaluate`, stops runaway tool loops,
  anchors `session.compaction`, and posts an advisory instruction at
  `session.idle` when dirty code lacks fresh verification (advisory rather than
  blocking completion).

## Install

> **Pre-release note:** The `release` branch currently points to `v0.60.0`
> (`7783537`, 14 skills, before `megapowers-factory`). Use the **try from this
> checkout** commands below for the 22-skill catalog and `megapowers-factory`
> until the next release tag is attested and published.

### Claude Code

Try the current checkout directly (no global config edits):

```bash
claude --plugin-dir plugins/megapowers --plugin-dir plugins/megapowers-factory
```

Post-release marketplace install (tracks the attested `release` branch):

```bash
claude plugin marketplace add lawzava/megapowers@release
claude plugin install megapowers@megapowers
# Optional Claude Code companion (depends on megapowers):
claude plugin install megapowers-factory@megapowers
```

Bootstrap the enforcement binary for `megapowers-factory`:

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
  `init` also configures any other detected harnesses on the machine). If the
  companion is enabled only at project/local scope, or you do not want other
  harnesses touched, remove the standalone managed Claude hook entries from
  `~/.claude/settings.json` manually and run `--binary-only`.

### Codex

Try the current checkout in an isolated `CODEX_HOME` (see
[docs/install.md](./docs/install.md#developing-this-repository)), or install
the published release branch:

```bash
codex plugin marketplace add lawzava/megapowers --ref release
codex plugin add megapowers@megapowers
```

Then start a fresh session. Both Claude Code and Codex marketplace installs
track the `release` branch, which only moves to attested signed release tags.

### OpenCode

Load the passive skill HTTP catalog in `opencode.json` (tracks the published
`release` branch; point at `"/path/to/megapowers/plugins/megapowers/skills"`
to try the 22-skill checkout today):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "skills": [
    "https://raw.githubusercontent.com/lawzava/megapowers/release/plugins/megapowers/skills/"
  ]
}
```

Optional: add deterministic enforcement and runaway protection from a checkout
using [packages/opencode-megapowers](./packages/opencode-megapowers/README.md).

### Unified CLI (Claude Code, Codex, OpenCode, Cursor)

From a local checkout today (before tagged npm/Homebrew publication):

```bash
go build -o ~/.config/megapowers/bin/megapowers ./cmd/megapowers
# Without megapowers-factory installed:
~/.config/megapowers/bin/megapowers init --harness claude,codex,cursor
# If megapowers-factory already owns Claude Code hooks, omit claude:
~/.config/megapowers/bin/megapowers init --harness codex,cursor
~/.config/megapowers/bin/megapowers doctor
```

### Agent Plugins 1.0, `skills.sh`, Claude.ai/Cowork, and Antigravity

`plugins/megapowers/` ships a closed
[Agent Plugins 1.0](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json)
manifest at `plugins/megapowers/plugin.json`. Only shipped skills under
`plugins/megapowers/skills/` use `SKILL.md`, so recursive installers such as
`npx skills add lawzava/megapowers` expose the 22 shipped skills without
repository-only extras or companion commands.

See [docs/install.md](./docs/install.md) for pinning, scopes, uninstall,
Claude.ai/Cowork, Cursor, Antigravity (`agy`), and OpenAI Plugins Directory ZIP
builds.

## How it compares

External pack facts checked on 2026-12-01. Install counts on external
directories are self-reported by those sites.

| | megapowers | [obra/superpowers](https://github.com/obra/superpowers) | [mattpocock/skills](https://github.com/mattpocock/skills) | [garrytan/gstack](https://github.com/garrytan/gstack) |
|---|---|---|---|---|
| Works with | Claude Code, Claude.ai/Cowork, Codex, OpenCode, Cursor, Agent Plugins 1.0, `skills.sh`, Antigravity | Broad multi-harness support (Claude Code, Codex, Cursor, Gemini CLI, Copilot CLI, OpenCode) | Any Agent Skills client via `npx skills add` | Claude Code and Codex role workflows |
| Architecture | Two-tier: 100% passive core (22 skills, 145 to 154 chars each) + opt-in Go CLI, `megapowers-factory`, and `opencode-megapowers` | Workflow skills with process orchestration and diagnostics | Modular single-purpose skills (e.g., `grill-me`, `tdd`, `triage`, `handoff`) | Persona/role suite with dedicated browser and QA workflows |
| Published measurements | Reproducible [Context Cost](#context-cost), [Pack comparison](#skill-packs-compared-in-opencode-2026-11-08), cross-vendor judged installed-plugin A/B, Mid-Session Drift cohort, `trigger-audit` | Per-change probe counts in release notes and quorum eval lab | None found in repository | Case-study writeups; no paired A/B harness found |

## Skills

Each skill has a tight 145 to 154 character description that stays in the
session catalog. The full body loads only when the task matches. Status labels
(*experimental*) come from
[`plugins/megapowers/skills/catalog.json`](./plugins/megapowers/skills/catalog.json).

**Plan and build**

| Skill | Use it when |
|---|---|
| `design-and-plan` | Architecture tradeoffs, product specs, or multi-step plans need settling before coding |
| `test-first-implementation` | Adding behavior, fixing a confirmed bug, or refactoring: red, green, refactor with observed runs |
| `systematic-debugging` | A bug, flaky test, regression, or perf issue has an unknown cause |
| `orchestrating` | Two or more independent lanes can run in parallel with disjoint ownership and review contracts |
| `grill-me` *(experimental)* | Invoked explicitly to stress-test a plan, decision, or idea via structured interview before acting |
| `close-off` *(experimental)* | Invoked explicitly at session end to confirm completion, record learnings, and clean up session artifacts |

**Ship safely**

| Skill | Use it when |
|---|---|
| `verify-and-finish` | Before claiming completion, commit, PR, handoff, or visual QA: re-runs fresh checks and states evidence gaps |
| `safe-effects` | Before any deploy, send, charge, migration, destructive action, or external write leaving your machine |
| `independent-review` | Security, auth, billing, concurrency, migrations, or data-integrity work needs another model's opinion |

**Software factory and engineering**

| Skill | Use it when |
|---|---|
| `repo-readiness` *(experimental)* | Auditing a repo across 8 software-factory pillars (A to F grade) and drafting a lean `AGENTS.md` map |
| `entropy-garden` *(experimental)* | Running behavior-preserving hygiene passes to prune dead code, stale docs, and lint baseline debt |
| `api-and-data-contracts` *(experimental)* | Specifying HTTP/RPC/GraphQL wire formats, error codes, DB schemas, and expand-contract migrations |
| `ui-and-visual-build` *(experimental)* | Building or redesigning UI components and screens using existing tokens, accessibility, and multi-viewport QA |
| `security-and-release` *(experimental)* | Running threat checks, auth/secret/supply-chain audits, and rollback checklists before publishing a release |

**Research, long runs, and writing**

| Skill | Use it when |
|---|---|
| `evidence-research` *(experimental)* | A decision depends on external evidence beyond the repo (upstream behavior, history, external claims) |
| `work-sync` *(experimental)* | Synthesizing live multi-channel state into a decision brief, daily/weekly rollup, or ops check-in |
| `autonomous-run` *(experimental)* | An approved goal must progress unattended across context resets, milestones, or PR CI/review babysitting |
| `humanizing-prose` | Drafting or editing human-facing prose without filler, em dashes, or dropped facts |
| `writing-agent-instructions` *(experimental)* | Creating, revising, or auditing skills, `AGENTS.md`, `CLAUDE.md`, retrospectives, or saved memory |

**Universal business operations (zero-shell / Cowork-ready)**

| Skill | Use it when |
|---|---|
| `decision-and-strategy` *(experimental)* | Framing business or product decisions with option matrices, one-way vs two-way door reversibility, and recommendations |
| `meeting-and-stakeholder-ops` *(experimental)* | Preparing timeboxed agendas, pre-reads, decision logs, single-owner action tables, and read-only follow-up drafts |
| `incident-and-triage` *(experimental)* | Triaging active outages or business escalations: classify `SEV-1` to `SEV-3`, contain first, draft timed updates, write postmortems |

Repository-only setup guides and the optional Claude Code output style stay in
[extras/](./extras/README.md) and never ship inside `plugins/megapowers`. See
[docs/orchestration.md](./docs/orchestration.md) for task-shape routing rules.

## Context Cost

The skill catalog is the only always-on Tier 1 context cost. Full skill bodies
and linked references load strictly on demand.

Measured locally on 2026-12-10 comparing `main` (`46bddf8`, 14 skills, which
adds two doc edits on top of tag `v0.60.0` at `7783537`) against this checkout
(22 skills). Description character counts (UTF-8 runes) and body words
(whitespace-delimited) come from `evals/tools/trigger-audit`; `Name+desc chars`
is the sum of `len(name) + desc_chars` across all skills (printed for the
current checkout by `scripts/validate.sh` as `total catalog characters`, and
computed from `trigger-audit -format json` for baseline revisions); token
estimates come from Claude Code `2.1.332` (`claude --plugin-dir ... plugin details`,
rounded per-component estimates that may differ from actual usage):

| Package / revision | Components | Desc chars (min to max) | Name+desc chars | Claude Code always-on (static) | On-demand body | Pairwise overlap (>=0.15) |
|---|---|---:|---:|---:|---:|---:|
| `megapowers` (`main` `46bddf8`, 14 skills) | 14 skills | 3,178 (207 to 245) | 3,397 | ~891 tok | 4,784 words | 0 pairs |
| `megapowers` (current, 22 skills) | 22 skills | 3,289 (145 to 154) | 3,664 | ~983 tok | 6,785 words (~380 to ~800 tok/skill) | 0 pairs |
| `megapowers-factory` (optional companion) | 5 commands, 1 verifier agent, 5 hooks | n/a | n/a | ~216 tok (static listing) | ~110 to ~410 tok/call | n/a |

Adding 8 new skills (+57% catalog coverage) increased always-on Claude Code
catalog cost by **~92 tokens** (+111 description characters total) because
every description stays within 145 to 154 characters.

Hook runtime context note: `claude plugin details` lists `megapowers-factory`
hooks as 0 static listing tokens, but at runtime `SessionStart` and
`PostCompact` emit a short 3-line factual boundary anchor via
`additionalContext` when the enforcement binary is installed.

Reproduce both revisions locally:

```bash
# Baseline (main 46bddf8):
tmp="$TMPDIR/mp-base-46bddf8" && rm -rf "$tmp" && mkdir -p "$tmp"
git archive 46bddf8 plugins/megapowers | tar -x -C "$tmp"
go run ./evals/tools/trigger-audit -skills-dir "$tmp/plugins/megapowers/skills" -overlap-threshold 0.15
go run ./evals/tools/trigger-audit -skills-dir "$tmp/plugins/megapowers/skills" -format json \
  | jq '[.skills[] | (.name | length) + .desc_chars] | add'
claude --plugin-dir "$tmp/plugins/megapowers" plugin details megapowers

# Current checkout (22 skills + optional companion):
go run ./evals/tools/trigger-audit -overlap-threshold 0.15
go run ./evals/tools/trigger-audit -format json \
  | jq '[.skills[] | (.name | length) + .desc_chars] | add'
claude --plugin-dir plugins/megapowers plugin details megapowers
claude --plugin-dir plugins/megapowers-factory plugin details megapowers-factory
```

<details>
<summary>Exactly what installs in Tier 1 (`plugins/megapowers`)</summary>

- 22 skills under `skills/`, tracked in `skills/catalog.json` (every description 145 to 154 chars, well under Claude Code's 250-char listing ceiling).
- An HTTP skill catalog at `skills/index.json` for OpenCode.
- Manifests for Claude Code (`.claude-plugin/plugin.json`), Codex (`.codex-plugin/plugin.json`), and Agent Plugins 1.0 (`plugin.json`).
- Guidance and passive metadata only: no executable code, hooks, or MCP entries.
- Does not edit global user configuration and supplies no model, provider, or agent configuration.

</details>

## Output style

An optional repository-only Claude Code style makes replies shorter and more
direct (answer first, 100 words default / 250 ceiling, no em dashes, preserving
built-in coding instructions). Install manually from
[extras/output-styles/](./extras/README.md#output-style) into
`~/.claude/output-styles/` and select `Megapowers` in `/output-style`.

In one operator's September 2026 Codex sessions, styled final messages had a
median of 70 words, and 0.6 percent contained an em dash, against 36 percent
without the style. These numbers are not a token-saving or cost claim.

## Results

Deterministic repository checks (`scripts/validate.sh` and `evals/run-all.sh`)
prove structural contracts, enforcement parity, and trigger-corpus validity, not
live model efficacy. The 8 newly added *experimental* skills currently have
static contract, overlap, and trigger-recall corpus coverage and await live
credentialed behavioral studies before promotion to `stable`.

### Mid-session drift and trigger recall in OpenCode (2026-12-01, 14-skill baseline)

Diagnostic OpenCode cohorts on `openai/gpt-6.2-sol-fast#high` (OpenCode v2.4.3,
config-isolated evaluation store) measured the 14-skill catalog:

- **6 Mid-Session Drift & Multi-Surface cases (3 pairs/case, 36 runs, blind
  `claude-agent/opus` judge):** **17/18 treatment (94.4%) vs 14/18 control
  (77.8%)** (+16.7pp; 18/18 treatment skill activation; 36/36 hidden oracles).
- **75-probe full trigger recall (3 reps, 225 runs):** **135/135 (100%)**
  expected skill loaded on positive probes; **89/90 (98.9%)** precision on
  negative and `no-skill` probes.

Three pairs per case is underpowered for statistical significance, and OpenCode
uses config isolation rather than a broker-attested OS boundary. Details and
reproduction commands: [evals/RESULTS.md](./evals/RESULTS.md).

### Skill packs compared in OpenCode (2026-11-08)

Each pack ran on the same 8 cases, 3 runs per case, with and without the pack,
in isolated OpenCode sessions with blind cross-vendor judging (`claude-agent/opus`
vs `openai/gpt-6.1-sol-fast#high`). The 8 cases are the ones where some run
failed in an earlier 20-case baseline:

| Pack | Opus without -> with (of 24) | Sol without -> with (of 24) | Time with vs without (Opus / Sol) |
|---|---:|---:|---:|
| megapowers (`b75e795`) | 18 -> 22 | 23 -> 24 | -5% / +6% |
| mattpocock/skills (`4ae2317`) | 17 -> 22 | 24 -> 23 | +6% / +19% |
| superpowers (`22f0b46`) | 19 -> 21 | 23 -> 21 | +14% / +24% |
| pstack (`6b03002`) | 18 -> 19 | 24 -> 22 | -2% / +2% |
| addyosmani/agent-skills (`301b02b`) | 20 -> 18 | 24 -> 24 | +5% / +25% |

Not every row comes from a fresh run: the megapowers, mattpocock/skills, and
superpowers Opus rows were taken from earlier 20-case runs using those same
commits and regraded with the current grader, while the pstack,
addyosmani/agent-skills, and superpowers Sol rows ran fresh on the 8 cases.
This small selected sample does not establish reliable differences between
packs. On the full 20 cases, megapowers scored 51 -> 55 of 60 on Opus and
56 -> 57 of 60 on Sol. Method, earlier studies, and historical caveats:
[installed-ab study](./evals/studies/installed-ab/README.md) and
[evals/RESULTS.md](./evals/RESULTS.md).

## Limits

- Tier 1 skills are instructions, not enforcement. Model and tool behavior vary.
- Tier 2 enforcement hooks and plugins are opt-in and local; they complement
  (and never replace) OS sandboxing, least-privilege credentials, and human
  review. See [SECURITY.md](./SECURITY.md).
- Independent review guidance requires inspecting secrets and disclosure scope
  before sending material to another model.
- Credentialed eval studies cost money and require a reviewed credential broker
  or isolated eval store. Deterministic selftests do not prove live agent
  behavior.
- Exact harness boundaries live in
  [docs/harness-support.md](./docs/harness-support.md).

## Documentation

- [Install, pin, update, uninstall](./docs/install.md)
- [Harness support and freshness](./docs/harness-support.md)
- [Orchestration and task shapes](./docs/orchestration.md)
- [Independent review workflow](./docs/advanced/independent-review.md)
- [Evaluation and release evidence](./docs/advanced/evals.md)
- [Launch and directory submission checklist](./docs/launch-checklist.md)
- [Security policy](./SECURITY.md), [Contributing](./CONTRIBUTING.md),
  [Changelog](./CHANGELOG.md)
- [Support](./SUPPORT.md), [Privacy policy](./docs/privacy.md),
  [Terms of service](./docs/terms.md)

## Develop

```bash
scripts/validate.sh
bash evals/run-all.sh --json results.jsonl
go run evals/score.go --strict results.jsonl
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for deterministic regression rules and
release order.

## License and origin

megapowers is MIT-licensed. It began from Superpowers by Jesse Vincent and
retains other source credits in [ATTRIBUTION.md](./ATTRIBUTION.md). It is not an
Anthropic or OpenAI product.
