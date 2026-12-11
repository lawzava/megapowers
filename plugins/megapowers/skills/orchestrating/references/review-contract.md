# Reviewer return and lead decision

Use the reviewer contract defined in `independent-review` (`verdict`,
`scope.creep`, `scope.shrink`, and `findings` with `severity`, `file`, `line`,
`claim`, and `evidence`).

## Canonical return shape

```yaml
verdict: pass | fail
scope.creep: []
scope.shrink: []
findings:
  - severity: blocker | major | nit
    file: internal/example/handler.go
    line: 42
    claim: nil dereference when header is absent
    evidence: TestHandlerMissingHeader panics at handler.go:42
```

## Lead adjudication

- Classify workaround justifications, skipped checks, and known-wrong patterns
  under `scope.shrink`.
- The lead computes `fail` when any `blocker`, `major`, `scope.creep`, or
  `scope.shrink` entry exists, regardless of `verdict`. Nits never fail.
- Missing fields, truncated returns, and unavailable reviews are gaps, not
  passes. Verify findings before acting; record concrete disproof for false
  positives.
- Retain the correction-round cap across fresh agents; start a fresh agent per
  round with the original brief plus all later directives.
