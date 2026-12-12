---
name: api-and-data-contracts
description: "Specify HTTP/RPC/GraphQL wire formats, error codes, DB schemas, and expand-contract migrations. Not for UI layouts or general feature build planning."
---

# API and Data Contracts

Settle wire formats, storage invariants, and evolution rules before writing
handlers or migrations. Breaking a live client or corrupting stored data costs
far more than an extra five minutes on the contract.

## Lock the boundary first

Specify only the changed boundaries. Distinguish missing, null and empty
values wherever they have different meanings.

- **All records:** exact field names, types, nullability,
  units, timezone/currency representation, and size limits. Validate untrusted
  inputs once at the boundary and reject unknown or malformed payloads clearly.
- **Events:** identity, ordering, delivery and duplicate handling.
- **Tables:** keys, constraints, defaults and invariants across rows.
- **Endpoint or RPC:** define an error taxonomy with stable codes, retry
  rules and safe details. For HTTP, map failures to status codes such as
  `409` for conflicts. Never expose stack traces or secrets.
- **Idempotency and pagination:** define idempotency keys or natural unique
  constraints for retriable writes; use cursor/keyset pagination for growing
  collections and bound page sizes explicitly.
- **Auth and tenancy:** state the required principal, scope, and tenant
  isolation predicate on every read and write query.

## Evolve safely without downtime

- Prefer additive changes (new optional fields, new endpoints, new columns
  with safe defaults). Never rename, drop, or narrow the type of a live field
  or column in one step.
- Stage breaking changes: expand, dual-write as needed, backfill in bounded
  batches, reconcile, cut over, then contract. Set stop thresholds and a
  recovery plan first (see [contract checklist](references/contract-checklist.md)).
  For a currency conversion, reconcile balances by account before cutover.
- Test contract boundaries directly: valid inputs, boundary/invalid inputs,
  authz denials, idempotent retries, and serialization round-trips.
- Flag database migrations, auth/billing payloads, and wire breaks for
  `independent-review` before merge.
