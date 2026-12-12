# How much checking does this import need?

Ask what could go wrong and which observation would change the decision.
Skip extra work that changes neither the outcome nor your confidence.
Keep required project checks and permission limits at every size.

## 1. Can I show the idea?

> Preview three fake CSV rows locally. Include a comma inside one name.
> Don't save or upload anything.

[Run the sample](../examples/csv-preview/README.md). If `Tea, green: 1`
splits into two items, the demo misrepresents the input. Check the three
printed lines. Stop there. There's no storage, service or rollout to plan.

## 2. Can someone rely on the preview?

> A row with a missing quantity hid every later item. Show the bad row,
> then keep going when the next record is readable.

Now silent loss matters. Reproduce the [early return](../examples/csv-preview/README.md)
in a scratch copy. Given `Pear,2`, `Plum` and `Lime,3` after the header,
require a row 3 warning **and** `Lime: 3`. Watch the test fail, restore
continuation and rerun after the last edit. Keep the separate stop on broken
quoting: guessing where a new record starts could mislabel data.
See [test-first implementation](../plugins/megapowers/skills/test-first-implementation/SKILL.md).
Use the [Go reference](../plugins/megapowers/skills/test-first-implementation/references/go.md)
only for an unresolved Go question. A label-only edit needs a text check,
not another regression test.

## 3. What can we tell a customer?

> Draft an update about that malformed sample. Alex proposed Tuesday.
> Priya will verify the import. No sender assigned. Don't send.

**Draft:** “The sample preview displayed two items and flagged a missing
quantity. No records were imported. Priya will verify the import. Tuesday
is a proposal, not a confirmed date.”

Check each claim against the sample or the notes. Leave the sender
unassigned. Don't open a mail client or share the file for a draft.
[Meeting templates](../plugins/megapowers/skills/meeting-and-stakeholder-ops/references/meeting-templates.md)
help when several decisions or owners could be confused.

## 4. Can a shared import resume?

This is a hypothetical migration, **not** a capability of the sample.

> Our checkpoint says 200 rows committed, but only 198 distinct keys match.
> Decide whether to resume. Read-only plan, no database changes.

**Hold.** A retry could duplicate purchases or overwrite newer values.
The demo has no stable record IDs. Don't use the item name as a key.
Compare the input digest, target environment, batch ID, last committed
checkpoint and actual destination keys and values. Account for rejects
and duplicates. Don't trust the checkpoint alone.

1. Before writes, confirm the authority for this target and operation is
   still valid. Recheck after interruptions. Get independent review under
   [disclosure rules](../plugins/megapowers/skills/independent-review/SKILL.md).
2. Keep old readers compatible. Rehearse a bounded batch and replay on
   synthetic data. Use a unique source ID plus import identity, not row
   number alone. Record each batch and checkpoint together. Replay must
   produce no extra rows. Stop on a conflicting value.
3. Resume only once every difference is explained and accepted. Compare
   source, accepted, rejected and persisted records after each batch.
   On any unexplained mismatch, pause. If bad writes landed, isolate the
   batch and decide with its owner whether to restore verified prior values
   or repair forward. Don't undo unrelated writes. Recovery needs its own
   authority and reconciliation. Retire the old format only after cutover.

See the [staged migration checklist](../plugins/megapowers/skills/api-and-data-contracts/references/contract-checklist.md)
and [effect checks](../plugins/megapowers/skills/safe-effects/SKILL.md).
Back to a local preview? Drop the migration plan, not the no-write limit.

## Notes for authors

These are editorial prompts, not evidence of product performance. See
[attribution and licenses](../ATTRIBUTION.md) for adapted guidance.

- Steve Krug, *Don't Make Me Think, Revisited*: where does a first-time installer hesitate?
- John Ousterhout, *A Philosophy of Software Design*: can the user check a change without learning adapter internals?
- Atul Gawande, *The Checklist Manifesto*: which omission would change the decision?
- Teresa Torres, *Continuous Discovery Habits*: what recent mistake should become the next example?
