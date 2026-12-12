# Contributing

Keep changes small. The passive core targets Claude Code and Codex.
Executable integrations ship separately.

## Report a missed check or unnecessary work

Describe one recent task. Use synthetic data and remove identifiers, private
paths, credentials and customer content. Don't post raw traces. For security
issues use [private reporting](SECURITY.md).

```text
Host/version, model, plugin version, optional hooks and mode:
Smallest prompt and starting state:
Expected result or action that should have stopped:
What happened instead (skill loaded, if observed):
How I noticed, what I corrected, and time or extra steps it cost:
One check that would catch the difference:
```

## Before a pull request

Run the deterministic checks:

```bash
scripts/validate.sh
(
  set -e
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/mp-evals.XXXXXXXX")
  bash evals/run-all.sh --json "$scratch/results.jsonl"
  go run evals/score.go --strict "$scratch/results.jsonl"
)
```

Then add the evidence the change needs. An "oracle" below is the check that
decides whether an eval trial passed.

| Change | Required evidence |
|---|---|
| Tool, manifest, or runner behavior | A regression test that fails first, then the focused test and the full deterministic checks |
| New or changed agent guidance | Reproduce the missing behavior or inspect the deficient contract; use task outcomes and an installed-plugin A/B comparison when a comparison would inform the change |
| Removed or compressed guidance | Deterministic checks, plus evidence for any published behavior the removed text carried |
| Editorial text | Link, reference, and deterministic checks only |
| Eval oracle | Proof that the oracle rejects a deliberately wrong artifact |

A runner selftest proves mechanics only. It is not behavioral evidence.

## Scope

- Keep Codex core-only. Claude Code also lists the optional companion.
  [The catalog](plugins/megapowers/skills/catalog.json) is the single source
  for skill inventory and maturity. Tests and docs derive current counts
  from it and never restate them. Update the [job map](README.md#skills)
  when a skill or its status changes.
- Keep skills portable across harnesses. Harness-specific mechanics belong in
  a narrow adapter or at a documented provider boundary.
- Prefer the agents, goals, permissions, worktrees, memory, and browser tools
  each harness already has.
- Do not add a model router, session prompt injection, scheduler, formatter,
  status line, or another harness without an explicit scope decision and fresh
  evidence.
- Add no unsourced model, benchmark, cost, context, or performance claims.
- Check `docs/rejected-proposals.md` before proposing an upstream idea, and
  record a declined proposal there with its reason.

## Code and prose

- Follow repository instructions and neighboring conventions.
- Deterministic glue and tests use the Go standard library. Shell entrypoints
  only launch Go commands. Use `go test ./...`
  for package tests and `scripts/validate.sh` for the canonical check.
- Keep tests outside the shipped plugin folder. `plugins/megapowers/` may
  hold no `*_test.go`, `testdata/`, or `evals/`; validation fails if it does.
- Add or change behavior test-first.
- Human-facing prose leads with the outcome, preserves source facts, and omits
  unsupported claims and session history.
- Keep commits conventional and focused. Do not add attribution or session
  trailers.

Use `writing-agent-instructions` when authoring skills or scoped project
instructions. Keep trigger terms in `description`, quote frontmatter values
that contain colons, and compare task outcomes separately from skill selection.

## Evaluation

The current evidence stack is documented in
[docs/advanced/evals.md](./docs/advanced/evals.md):

1. deterministic regressions for mechanics;
2. trigger recall, which checks from the trace that the right skill was
   selected;
3. optional credentialed installed-plugin A/B for comparative behavior;
4. exact-tag install smoke after publication.

Published rows must identify source, harness, CLI, model, effort, prompt,
fixture, plugin, environment, status, and artifacts. Malformed, incomplete,
indeterminate, timed-out, or harness-error data fails closed.

## Release sequence

1. Write the changelog entry, set the version, and freeze the candidate
   revision.
2. Run deterministic validation.
3. Run `scripts/release.sh X.Y.Z`; it validates the clean, already-versioned
   candidate without mutating, tagging, or publishing it.
4. Review the diff, push the exact revision, and wait for remote CI on it.
5. With CI green, create the signed tag and GitHub release; each needs its own
   authorization. The release workflow fast-forwards the `release` branch to
   the attested tag; installs track that branch.
6. Run exact-tag install smoke against the public tag.

The same order, with the study boundaries, is in
[docs/advanced/evals.md](./docs/advanced/evals.md).
