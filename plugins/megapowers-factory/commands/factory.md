---
description: Run a risk-tiered software factory workflow (Tier 0 fast, Tier 1 TDD + fresh oracle, Tier 2 spec + fence + independent review).
---

Execute the user's request through Megapowers risk-tiered factory rules:

1. Classify the full working tree (committed, staged, unstaged, and untracked files) against the resolved base commit (`<base_ref>`, from `blueprint.json` `base_branch` or target PR base) using rename-safe paths and the observed changed-line count:
   - Compute `<changed_lines>` across committed, staged, unstaged, and untracked changes against `<base_ref>`.
   - Collect the union of staged, worktree, and untracked paths to a temporary file, stopping immediately if any git command fails, then classify:
     `tmp=$(mktemp) && git diff --cached --no-renames --name-only -z <base_ref> > "$tmp" && git diff --no-renames --name-only -z <base_ref> >> "$tmp" && git ls-files --others --exclude-standard -z >> "$tmp" && megapowers blueprint -blueprint blueprint.json -lines <changed_lines> -files-from0 "$tmp"; rm -f "$tmp"`
   - Treat missing paths, a failed path-collection command, or an omitted `-lines` count as unclassified (at least Tier 1; never downgrade to Tier 0 without full evidence).
   - Reclassify the final working tree diff before selecting final verification and review gates. Tier 2 overrides Tier 1 and Tier 0 (instructions, CI, security, hooks, auth, billing, migrations, concurrency, or data semantics).
2. Follow `design-and-plan` for unclear contracts or Tier 2 work, `test-first-implementation` for behavior changes, and `orchestrating` with disjoint file fences for parallel work.
3. Run fresh canonical verification gates (`verify-and-finish`) and independent review (`independent-review`) for Tier 2 or >100-line non-test diffs before reporting `VERIFIED`.
