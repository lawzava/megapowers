# Gardening playbook

## Priority order

1. Broken commands or links in `AGENTS.md` and `README.md` (mislead every
   future agent and human session).
2. Unreferenced files, dead exports, and stale feature flags.
3. Shrinkable linter/archlint baseline exclusions.
4. Duplicate scripts or drifting config copies.

## Canonical diff check

```text
Class: dead-code + doc-links
Removed: 3 unreferenced helpers (0 callers via rg + gopls), 2 broken doc links
Unchanged: public API surface, test suite (100% pass before and after)
Permanent guard: link check already enforced in the repo validation command
```
