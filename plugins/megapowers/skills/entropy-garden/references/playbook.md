# Gardening playbook

## Priority order for a full audit

1. Broken commands or links in `AGENTS.md` and `README.md` (mislead every
   future agent and human session).
2. Unreferenced files, dead exports, and stale feature flags.
3. Shrinkable linter/archlint baseline exclusions.
4. Duplicate scripts or drifting config copies.

## Canonical diff check

```text
Class: dead-code
Removed: 3 private helpers (0 callers via rg + gopls, no dynamic use)
Unchanged: public API surface, test suite (100% pass before and after)
```
