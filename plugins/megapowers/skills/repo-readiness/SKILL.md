---
name: repo-readiness
description: "Audit a repository across 8 software-factory pillars, score it A-F, and draft a lean (<100-line) AGENTS.md map. Not for feature builds or bug fixes."
---

# Repo Readiness

Turn any repository into an agent-ready software factory in one pass. Inspect
first; edit files only when the user asks.

## Audit the 8 pillars

Run `megapowers ready --repo .` when available. Otherwise inspect the checkout
directly across all 8 pillars (see [scorecard rubric](references/scorecard.md)):

1. **Agent map:** `AGENTS.md` (or the repository's primary agent instruction
   file) present and `<= 150` lines (audit pass threshold; target under
   100-120 lines when drafting fresh). Bloated always-on docs add token drag
   and dilute rules.
2. **Delivery blueprint:** `blueprint.json` with named gates, `risk_tiers`
   (`Tier 2 > Tier 1 > Tier 0`, test files excluded from Tier 0, bar-guard on
   all tiers), and `merge_policy`.
3. **Arch and lint boundaries:** `.archlint.json` or repo linter configs whose
   failures tell the agent how to fix violations.
4. **Deterministic quality gates:** one canonical local command (`Makefile`,
   `justfile`, `package.json`, `go.mod`, `Cargo.toml`, or repo validation
   script) covering format, lint, typecheck, and tests.
5. **CI and security hygiene:** CI workflow running the same canonical gates on
   every PR, plus `.gitignore` and secret-scanning hygiene.
6. **Automated test suite:** real unit/integration tests that fail on broken
   behavior and run deterministically without manual setup.
7. **Enforcement guardrails:** local CLI/hook enforcement (`megapowers init` or
   harness-native permissions and sandboxing) protecting external effects,
   bar-guard, and fresh verification.
8. **Git and worktree readiness:** clean Git repository with committed `HEAD`
   and working isolation (`git worktree`, sandbox, or container).

## Produce the scorecard and smallest fixes

Report the overall **A-F grade** (`A >= 90`, `B >= 80`, `C >= 70`, `D >= 60`,
`F < 60`), each pillar's `PASS`, `WARN`, or `FAIL` state with observed file
evidence, and the top 1 to 3 highest-leverage remediations in order.

When asked to remediate:

- Draft `AGENTS.md` under 100 lines as a map (exact build/test/lint commands,
  repo boundaries, and links to deeper docs), never an encyclopedia.
- Wire missing gates to real existing commands; never invent fake scripts or
  weaken existing checks.
- Verify any new config or gate command runs cleanly before claiming ready.
