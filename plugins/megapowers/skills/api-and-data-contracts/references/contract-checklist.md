# API and schema contract checklist

## Backwards-compatibility rules

| Change | Safe in one deploy? | Required migration path |
|---|---|---|
| Add optional response field | Yes (if clients ignore unknown fields) | Default cleanly when omitted; otherwise upgrade clients first |
| Add optional request field | Only if ignoring it preserves client intent | With strict unknown-field rejection or semantic behavior, deploy supporting servers before clients send it |
| Add nullable column or default-valued column | Depends on engine, version and default expression | Estimate rewrite and lock time at actual table size; stage if above the lock budget |
| Rename or remove live field/column | No | Expand -> dual-write/backfill -> switch readers -> drop |
| Change enum/error code meaning | No | Version endpoint or add new code, deprecate old |

## Canonical error envelope example

```json
{
  "error": {
    "code": "CONFLICT_DUPLICATE_IDEMPOTENCY_KEY",
    "message": "Request key was already used with a different payload.",
    "request_id": "req_01J9X..."
  }
}
```
