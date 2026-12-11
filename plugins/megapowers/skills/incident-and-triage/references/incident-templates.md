# Incident update and postmortem templates

## Canonical live update draft

```text
[SEV-2] Checkout webhook delays - Mitigating (14:20 UTC)
Impact: ~12% of payment confirmations delayed 5-10 min since 14:02 UTC; no duplicate charges observed.
Action: Rolled back worker image v4.18.2 -> v4.18.1 at 14:16 UTC; queue depth dropping (4,200 -> 1,100).
Next update: 14:35 UTC or sooner on full recovery.
```

## Postmortem sections

1. **Summary & Impact:** exact UTC window, severity, affected scope.
2. **Timeline:** timestamped detection, escalation, mitigation, and recovery.
3. **Root Cause & Contributing Factors:** system/process gaps, not individual blame.
4. **Action Items:** concrete prevention/detection fixes with single owner and due date.
