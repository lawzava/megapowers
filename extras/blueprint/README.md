# Portable blueprint

`blueprint.schema.json` describes a `blueprint.json` that any repository can
carry. It sets setup probes, gates, risk tiers, sandbox, merge policy and
roles for an autonomous ticket run. Run the classifier inside this repository
via `go run ./extras/blueprint/classify.go`, or use the standalone unified CLI
binary (`megapowers blueprint ...`) in any other repository.

```bash
go run ./extras/blueprint/classify.go -blueprint blueprint.json -validate
git diff --no-renames --name-only -z main...HEAD | go run ./extras/blueprint/classify.go -lines 40 -files-from0 -
# Or from any repository with the unified binary:
git diff --no-renames --name-only -z main...HEAD | megapowers blueprint -blueprint blueprint.json -lines 40 -files-from0 -
```

Always pass `--no-renames -z` with `-files-from0 -` (or `git diff --name-status -z main...HEAD`
with `-name-status-z -`). Plain `git diff --name-only` reports only the destination of a
rename, which would downgrade a Tier 2 rename such as `AGENTS.md` to `docs/old-agents.md`
into Tier 0, and quotes non-ASCII or special characters in paths.

The tool prints JSON with `tier`, `bar_guard` and `reasons`. Exit codes: 0
success, 1 invalid blueprint or diff, 2 usage error.

## Verification scopes

For receipt-enabled hosts, opt in by adding `verification_scopes` alongside
`gates` in the repository's `blueprint.json`. For example:

```json
{
  "gates": {
    "api": ["go", "test", "./api/..."],
    "frontend": ["npm", "test"],
    "lint": ["make", "lint"]
  },
  "verification_scopes": {
    "api": ["api"],
    "frontend": ["web", "ui"],
    "lint": ["."]
  }
}
```

Every matching gate must pass after the edit. A change to `api/handler.go`
needs `api` and `lint`. `api2/` only matches `lint`. Use repository-relative
directories, not globs. Run each exact command from the root, without a
wrapper, pipeline or extra flags. Use simple argument words without embedded
spaces or shell operators. The check observes commands; it never runs
commands from the blueprint. A declaration is a coverage assertion by the
project, not proof that its tests are adequate.

An unmapped file remains unverified. Run `megapowers blueprint -validate`
to check the declarations. Remove `verification_scopes` to restore runner
heuristics. Hosts with no receipt events cannot enforce this mapping.

## Risk tiers

Precedence is **Tier 2 > Tier 1 > Tier 0**, taken as the maximum across every
changed file.

1. **Tier 2** when any file matches `tier2_deny_zone_globs`, even if it also
   matches a Tier 0 glob. `AGENTS.md` matches `**/*.md` and is still Tier 2.
   The classifier always treats `AGENTS.md`, `CLAUDE.md`, `blueprint.json`,
   `.archlint.json` and `.github/workflows/**` as Tier 2, so a worker cannot
   lower the tier of its own rules. Deny-zone matching ignores case.
2. **Tier 0** when every file matches `tier0_mechanical_globs`, no file is a
   test file, and the diff changes at most `tier0_max_changed_lines` lines.
3. **Tier 1** for every other diff, including an empty diff.

Test files (`*_test.go`, `*.test.*`, `*.spec.*`, `test_*`, `tests/**`,
`__tests__/**`) are never Tier 0: a test edit can weaken an assertion or skip
a test. Validation rejects any Tier 0 glob that matches them.
`bar_guard_all_tiers` must stay `true`: the bar guard runs on every tier.

## Sandbox fallback

`sandbox.preferred` is `bwrap`, `container` or `worktree`. `bwrap` needs Linux
with unprivileged user namespaces. When the host lacks the preferred sandbox,
`sandbox.fallback` decides: `worktree` continues in a separate Git worktree
without process isolation; `none` stops the run. Guard platform-specific
setup probes, for example:

```json
["sh", "-c", "if [ \"$(uname -s)\" = Linux ] && command -v bwrap >/dev/null 2>&1; then bwrap --ro-bind / / -- /usr/bin/true; fi"]
```

## Single-vendor review

`review.strategy` is `cross-vendor-if-available` (default) or
`fresh-context-subagent`. The first uses a reviewer from another model vendor
when one is available, else a fresh-context subagent. The second always uses a
fresh-context subagent, so a single-vendor subscription still gets independent
review. `model`, `effort` and `max_turns` are optional hints.

## Merge policy

`merge_policy` defaults to `never-auto-merge`. Other values are
`pr-ready-only`, `owner-policy` and `lawzava-rule`.
