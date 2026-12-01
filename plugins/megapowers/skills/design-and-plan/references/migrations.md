# Zero-downtime migrations and large refactors

Use this reference when changing schemas, stored data, wire protocols, or wide
module boundaries without breaking live traffic or rollbacks.

## Expand, backfill, verify, contract

Split every breaking change across separate, independently shippable releases:

1. **Expand:** add the new column, table, field, or interface alongside the old
   one. Keep old readers and writers working. Avoid table-locking DDL (such as
   adding a `NOT NULL` column with a rewrite or unindexed foreign key) on live
   tables; use concurrent/online index builds and explicit lock timeouts.
2. **Dual-write and backfill:** write both representations for new mutations,
   then backfill historical records in bounded, idempotent, resumable batches
   with rate throttling and progress checkpoints. Guard every backfill write
   atomically against the source version or monotonic `updated_at` predicate so
   an in-flight backfill cannot overwrite a newer dual-write (use
   `WHERE new_col IS NULL` only when `NULL` is a reserved unpopulated sentinel
   that live dual-writes can never legitimately write). Never run an unbounded
   single transaction over production data.
3. **Reconcile:** verify parity between old and new representations (row counts,
   null/edge invariants, checksums or sampled field comparisons, and shadow-read
   mismatch counters) before switching readers.
4. **Cut over with a rollback window:** switch reads to the new path behind a
   flag or reversible config while dual-write remains active. Monitor error
   rates, latency, and data drift across one full operational cycle before
   turning off the old writer.
5. **Contract:** remove legacy writes, columns, or compatibility shims only in a
   later release after confirming zero live callers or readers in production
   telemetry and code search.

## Codebase-wide refactors

- Land mechanical renames and behavior changes in separate commits or PRs.
- Keep intermediate states green: every slice must build and pass tests on its
  own.
- Check untouched callers, generated code, serialization tags, and persisted
  fixtures before deleting the legacy symbol.
- Treating a destructive schema drop or irreversible backfill as an outward
  mutation requires `safe-effects` approval and target readback.
