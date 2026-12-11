---
name: incident-and-triage
description: "Triage active software or business incidents: classify severity, contain impact first, draft timed updates, and write postmortems. Not for unit bugs."
---

# Incident and Triage

During an active outage, customer escalation, or operational break, restore
service and bound blast radius before hunting for the full root cause. Works
across engineering outages and business-operations escalations.

## 1. Classify severity and impact immediately

Record what is directly observed right now (never guess):

- **Blast radius:** who and what is impacted (customers, revenue, data
  integrity, internal teams), start time, and current trajectory (worsening,
  stable, recovering).
- **Severity:** `SEV-1` (active outage, data loss, security breach, or major
  revenue stop), `SEV-2` (degraded core flow or high-priority customer block),
  `SEV-3` (localized defect with workaround).
- **Roles:** name one Incident Commander (coordinates decisions/comms) and
  technical/ops responders.

## 2. Contain and mitigate before deep forensics

- Prefer the fastest reversible mitigation (rollback, feature flag off, traffic
  shift, rate limit, manual customer workaround) over writing a fresh fix under
  pressure.
- Confirm every external or production-mutating action (including rollbacks,
  config changes, outbound sends, and connector updates to customer records)
  under `safe-effects`, and verify live readback after execution. When tools or
  authority are missing, hand off the exact proposed action, target, and
  readback check instead of acting.
- Preserve volatile evidence (logs, timestamps, failing IDs, metrics) before
  restarting or rotating state when safe to do so.

## 3. Communicate on cadence and close cleanly

- Draft concise stakeholder updates (`Status`, `Impact`, `Mitigation in
  progress`, `Next update at <UTC time>`) without speculation or blame; treat
  drafts as read-only until authorized to post.
- After recovery, write a blameless postmortem with exact UTC timeline, root
  cause, detection gap, and owned corrective actions with due dates (see
  [incident templates](references/incident-templates.md)).
