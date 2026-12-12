# Repository Instructions

## Scope

This repository publishes harness-neutral Agent Skills in the passive
`megapowers` core and a separate optional `megapowers-factory` companion
for Claude Code. Claude Code and Codex remain the tested core install targets;
the skills and their supporting files may be copied into other skill-loading
harnesses. Harness-specific bindings and hooks belong in the user's local
setup, not in the shared skill bodies. The read-only `session-mine` tool reads only
local Claude Code and Codex transcript files, plus the identifier, provider,
label and session fields of local Paseo agent records and the target type and
run agent identifiers of local Paseo schedule records, which mark
machine-written first prompts; the repository-only
`scripts/cmd/opencode-export` and `scripts/cmd/opencode-mine` tools export and
mine OpenCode sessions outside the shipped plugin. Keep every shipped artifact public-safe: no
personal secrets, machine-specific paths, or undeclared private services.

## Authority

Repository instructions, existing code, and configured project tools are authoritative; skills supply defaults only where the repository is silent.
Read the instructions and nearby implementation before choosing a pattern.

## Working Rules

- One writer owns a shared branch, its Git state, integration, and final
  verification. Other agents work read-only, in isolated worktrees, or return
  patches under explicit non-overlapping ownership.
- For behavior changes, write and run a failing test before implementation.
  Diagnose unknown failures before editing. Run focused checks while iterating
  and the canonical suite before a completion claim.
- Treat agent and reviewer output as claims. Re-run the relevant oracle
  yourself, and keep local, external, and user-visible verification distinct.
- Before a deploy, send, charge, migration, destructive action, or external
  write, confirm authority for the exact target, effect, environment, and
  scope. Read back the target after execution.
- Make the smallest complete change. Preserve user-owned edits, avoid adjacent
  cleanup, and remove only code made unused by the change.

## Communication

Apply the prose contract to plans, task briefs, commits, responses, reviews,
PRs, docs, release notes, and errors. Lead with the outcome; keep only facts
and reasoning the reader needs. Preserve identifiers, numbers, commands,
caveats, uncertainty, and decisions. Remove padding, never invent facts, and
leave already-direct prose alone.
Attribute load-bearing claims to a named source, direct observation, or explicit
uncertainty. Replace vague evaluation with the actor, mechanism, scope,
condition, or measurement.

## Skills

- Skill frontmatter contains only `name` and a task-triggering `description`
  (at most 1024 characters), as plain text.
  Explicit-only Codex policy belongs in
  `agents/openai.yaml`. Use no `when_to_use`; put trigger phrases in `description`.
  The core plugin contains no executable code, hooks or MCP entries.
  Quote YAML values containing colons. Components remain at
  plugin root under `skills/`.
- Keep judgment in skills and deterministic policy in tests or tools. Required
  references are linked directly; optional details load only when relevant.
- Do not commit generated agent workspaces or planning artifacts under
  `docs/megapowers/`, `docs/plans/`, `docs/specs/`, `.omc/`, `.claude-flow/`,
  or `.swarm/`.

## Tooling and Git

- New repository glue is Go. Application code follows its project language;
  shell entrypoints launch Go commands.
- Commit only when the user directs. Use focused conventional commits, stage
  explicit paths, never bypass hooks or ignored-path policy, and never rewrite
  shared history without explicit approval.
- Honor `TMPDIR`. Resolve an unset value before use, keep large scratch data on
  disk-backed storage, and clean up only scratch this process owns.

## Verification

Native eval cases live in `evals/native/`. Keep tests outside the shipped
plugin folder: never add a `*_test.go`, `testdata/`, or `evals/` path under
`plugins/megapowers/`.

Run `scripts/validate.sh` after meaningful changes. When installed, also run:

```bash
claude plugin validate --strict .claude-plugin/marketplace.json
claude plugin validate --strict plugins/megapowers
```
