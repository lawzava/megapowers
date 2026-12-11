# Factory readiness scorecard rubric

Each pillar scores `12.5` points (`PASS = 12.5`, `WARN = 6.25`, `FAIL = 0`) for
a 100-point total mapped to `A (90+)`, `B (80-89)`, `C (70-79)`, `D (60-69)`,
and `F (<60)`.

## Pillar checklist

| Pillar | Pass condition | Typical remediation |
|---|---|---|
| Agent Map | `AGENTS.md` (or primary repo instruction file) exists, non-empty, <=150 lines (warn >150) | Trim or draft a concise map (target <=100-120 lines) of commands, boundaries, and doc pointers |
| Delivery Blueprint | Valid `blueprint.json` with gates, deny zones, bar-guard | Add `blueprint.json` with Tier 2 deny zones covering rules/CI/auth |
| Arch & Lint | `.archlint.json` or repo linter config present | Add repo linter or import-boundary rules with fix hints |
| Quality Gates | Reproducible format/lint/test entrypoint | Add one canonical command (`Makefile` target or repo validation script) |
| CI & Security | CI workflow + `.gitignore` present | Add PR workflow running canonical gates and secret scan |
| Test Suite | Real automated test files present | Add unit/integration tests around critical paths |
| Guardrails | Installed enforcement binary + verified harness hooks | Run `megapowers init` (or `--binary-only` with companion plugin) |
| Git Isolation | Git repo with committed `HEAD` | Initialize Git and create initial commit |

## Canonical example output

```text
Factory Readiness: Grade B (88/100)
  [PASS] Agent Map              AGENTS.md present (86 lines)
  [PASS] Delivery Blueprint     blueprint.json valid
  [WARN] CI & Security Hygiene  .gitignore present, no CI workflow
         fix: Add .github/workflows/ci.yml running the canonical check command
```
