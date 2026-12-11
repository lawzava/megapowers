---
name: api-and-data-contracts
description: "Specify HTTP/RPC/GraphQL wire formats, error codes, DB schemas, and expand-contract migrations. Not for UI layouts or general feature build planning."
---

# API and Data Contracts

Settle wire formats, storage invariants, and evolution rules before writing
handlers or migrations. Breaking a live client or corrupting stored data costs
far more than an extra five minutes on the contract.

## Lock the boundary first

Before implementing an endpoint, RPC, event, or table change, specify:

- **Request and response schema:** exact field names, types, nullability,
  units, timezone/currency representation, and size limits. Validate untrusted
  inputs once at the boundary and reject unknown or malformed payloads clearly.
- **Error taxonomy:** map domain failures to stable status codes and machine-
  readable error codes (`400`/`422` validation, `401`/`403` auth, `404`
  missing, `409` conflict, `429` rate limit, `5xx` transient) without leaking
  stack traces or secrets.
- **Idempotency and pagination:** define idempotency keys or natural unique
  constraints for retriable writes; use cursor/keyset pagination for growing
  collections and bound page sizes explicitly.
- **Auth and tenancy:** state the required principal, scope, and tenant
  isolation predicate on every read and write query.

## Evolve safely without downtime

- Prefer additive changes (new optional fields, new endpoints, new columns
  with safe defaults). Never rename, drop, or narrow the type of a live field
  or column in one step.
- Stage breaking schema or API moves as expand, dual-write/backfill,
  reconcile, cutover, and contract (see [contract checklist](references/contract-checklist.md)).
- Test contract boundaries directly: valid inputs, boundary/invalid inputs,
  authz denials, idempotent retries, and serialization round-trips.
- Flag database migrations, auth/billing payloads, and wire breaks for
  `independent-review` before merge.
