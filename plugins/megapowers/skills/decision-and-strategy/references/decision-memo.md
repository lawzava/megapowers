# Decision memo template

## Example with illustrative estimates

```markdown
Decision: Adopt annual billing default on self-serve checkout (Owner: VP Product, Due: 2026-05-15)
Reversal: A flag restores the old default for future signups. Existing charges still stand.
Recommendation: Option B (annual default with visible monthly toggle)

| Criterion | Option A (status quo) | Option B (annual default) | Option C (annual only) |
|---|---|---|---|
| Cash flow | Baseline | +18-25% upfront (est.) | Highest |
| Conversion risk | None | Low (toggle visible) | High (SMB drop-off) |
| Support load | Baseline | Low | High refund volume |

Key assumption to test: Monthly toggle keeps checkout conversion within 2% of baseline (14-day A/B).
Next step owed: Approve 14-day 20% traffic experiment.
```
