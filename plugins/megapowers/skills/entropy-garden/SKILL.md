---
name: entropy-garden
description: "Prune stale docs, dead code, broken links, lint drift, and tech-debt baselines without changing behavior. Not for new features or active bug fixes."
---

# Entropy Garden

Keep repositories lean and trustworthy by removing accumulated drift in small,
behavior-preserving passes. Never mix cleanup with feature work or refactors
that alter public contracts.

## Scope the gardening pass

Pick one bounded maintenance class per PR or pass so review stays mechanical:

- **Doc and link drift:** check the changed target. For a full audit,
  verify every command, flag, path, and relative link
  in `README.md`, `AGENTS.md`, and `docs/` against current code. Delete stale
  claims instead of appending caveats.
- **Dead code and unused assets:** prove an export, helper, feature flag, or
  fixture has zero live callers (including reflection, build tags, dynamic
  imports, and CI scripts) before deleting it.
- **Boundary and baseline shrinkage:** tighten `.archlint.json`, linter
  baselines, or waiver counts downward; never add an exclusion or suppress a
  warning to make a check green.
- **Dependency and config hygiene:** remove unused packages, duplicate config
  keys, and obsolete workflow steps after confirming no job references them.

## Prove zero behavioral drift

1. Verify the touched item and run required gates. For a full audit, compare
   canonical test, lint, and build results before and after cleanup.
2. Inspect `git diff --stat` to confirm every touched file belongs to the
   chosen maintenance class; revert accidental adjacent edits.
3. Preserve user-owned edits, public APIs, and regression tests; never delete
   a test simply because it is slow or inconvenient.
4. For recurring drift you fix more than once, propose or add a deterministic
   lint or contract check so the problem cannot return (see
   [gardening playbook](references/playbook.md)).
