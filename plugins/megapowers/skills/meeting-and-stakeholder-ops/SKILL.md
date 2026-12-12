---
name: meeting-and-stakeholder-ops
description: "Prepare tight meeting pre-reads, agendas, decision logs, owner/due-date actions, and follow-up drafts. Not for live status rollups or outbound sends."
---

# Meeting and Stakeholder Ops

Make meetings produce decisions instead of status theatre, and turn raw notes
or transcripts into crisp owners, due dates, and safe follow-up drafts. Works
with or without a code repository.

## Before the meeting (pre-read and agenda)

- State the **goal** in one line (decision, alignment, review, or unblock). If
  status can be read async, recommend canceling or shortening the meeting.
- Structure the agenda by **timeboxed decision items** with an owner and
  pre-read context per item (never a vague topic list).
- List open questions stakeholders should answer ahead of time, with a default
  recommendation for each.

## After the meeting (notes to commitments)

Extract only durable outputs from transcripts, notes, or recordings; skip
chronological blow-by-blow summaries:

1. **Decisions made:** exact choice, rationale, and who approved it. Say
   when no decision was reached. A suggestion assigns nobody.
2. **Action items:** concrete deliverable, single named owner, and explicit
   due date. Mark missing owners or dates `TBD`; never invent them.
3. **Open risks and parking lot:** unresolved items, who owns follow-up, and
   when they revisit.

## Follow-up drafts stay read-only

Draft recap emails, Slack messages, or tracker updates in the user's voice
(`humanizing-prose`) clearly labeled as drafts with their intended channel and
recipients (see [meeting templates](references/meeting-templates.md)). Never
send messages, invite guests, or update trackers without explicit confirmation
under `safe-effects`.
