---
name: repo-readiness
description: "Audit a repository across 8 software-factory pillars, score it A-F, and draft a lean (<100-line) AGENTS.md map. Not for feature builds or bug fixes."
---

# Repo Readiness

Identify what would most help the next contributor. Edit only on request.

## Inspect the 8 pillars

Use `megapowers ready --repo .` if available or inspect the checkout using
the [scorecard rubric](references/scorecard.md). Separate the agent map,
lint configuration, candidate validation files, CI, tests and Git from
optional blueprint and local integration checks.

Report project signals with evidence and one useful next fix. The legacy
A-F grade includes optional setup. It does not measure software quality or
prove any checks ran.

## When asked to remediate

- Draft `AGENTS.md` under 100 lines as a map (exact build/test/lint commands,
  repo boundaries, and links to deeper docs), never an encyclopedia.
- Wire missing gates to real existing commands; never invent fake scripts or
  weaken existing checks.
- Verify any new config or gate command runs cleanly before claiming ready.
