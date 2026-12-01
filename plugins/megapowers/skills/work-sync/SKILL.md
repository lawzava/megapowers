---
name: work-sync
description: "Synthesize live state into decision briefs, daily/weekly rollups, ops check-ins, or cross-channel syncs with owners, tradeoffs, and verified changes. Drafts never send. Not for external message drafting, deep research, or code specs."
---

# Work Sync

Turn scattered activity into decisions, owners, and verified state. Keep briefs
scannable and action-oriented across chat, trackers, docs, calendars, and code
surfaces.

## Gather live state first

Check primary sources before summarizing: active threads (top-level and replies),
issue trackers, calendars, documents, and recent repository or deployment state.
Never treat yesterday's summary, an unsent draft, or a status file as current
state. Distinguish what changed since the last sync from unchanged background.
Name every source checked and every channel or tool that was unreachable.

## Structure by operator action

Lead with what needs the reader's attention now, in four buckets:

1. **Decisions needed:** each open choice, the recommended option, the tradeoff,
   who is waiting, and any deadline.
2. **Active blockers:** what is stuck, its owner, what was tried, and the next
   concrete unblock step.
3. **Verified progress:** completed work backed by a live link, artifact, or
   observed state; omit noise and unchanged items.
4. **Open commitments:** carried-forward follow-ups with owner and due date;
   drop an item only after observing completion in its primary source.

## Separate certainty and keep drafts safe

Attribute every load-bearing status claim to a dated primary source (`observed`),
and mark anything else `inferred`, `stale`, or `unknown`. Do not smooth over
missing replies, stale timestamps, or conflicting owners.

Preparing a brief, meeting prep, tracker rollup, or follow-up list never
authorizes sending a message, posting an update, or mutating a tracker. Use
`safe-effects` before any external write or post, and `humanizing-prose` when
drafting text to send under the user's name. Keep briefs inline unless the user
asks for a saved document or tracker update.
