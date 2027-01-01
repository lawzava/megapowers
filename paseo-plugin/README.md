# Megapowers Factory for Paseo

Open **Factory** from the sidebar or Command Center. Start in **Sessions**
to find a question, error or active turn. Select a row to open the native
conversation inside Factory. Answer there, or use **Context** for linked goals
and local records. The composer shares the session's draft and attachments.
Sending, stopping and responding here have the same effects as in Paseo.
Nothing is answered automatically. If embedded chat is unavailable, use
**Open in Paseo chat**.

This local V1 targets Paseo 0.23.2 with background workspaces. Use a
standalone copy of this directory, including both entry points and the
`client`, `server` and `shared` directories. No other plugins are needed.
Goal storage requires the daemon's plugin data directory and Node SQLite
support (tested with Node 24). Without these, use Sessions.

**Open** shows work in progress and pending requests. **Attention** counts
live questions and permissions, not status notices. **Errors** lists failed
sessions or unavailable providers. **All** includes idle and closed sessions.
Managed workers appear only when they have a request, or as linked context.
With six or more matching requests, **Open** and **Attention** offer workspace
shortcuts. Each question or permission counts separately. Error and waiting
counts show matching sessions in that workspace, not causes of the requests.
On a roomy desktop, the full queue groups 6–24 requests into two columns
when it can identify 2–6 workspaces. Select a heading to filter, or **Review**
beside it to open a request and keep **Next** in that workspace. Review
starts with the owner of the blocked step holding up the most other steps.
With no confirmed blocker it opens the first listed request. It never replies
for you. Search, workspace scope and session details use the regular list.
Select a workspace to narrow all session filters and **Next** to that
workspace on that host. **All workspaces** clears the scope, keeping your
search and filter. Requests without a workspace ID stay in the full list.
The count elsewhere covers only matching requests on the available pages.
**Turn** measures time since the active turn started, not the age of a request.
Request labels show the operation when Paseo supplies a known category.
**Provider unavailable** and **Session error** are separate status flags.
Neither establishes the cause. Check details in chat.

Requests, waits and errors show a goal and step only for a confirmed assignment
to that session. **Impact unknown** means no request in view has a confirmed
active link. A named prerequisite belongs to the step, not the runtime wait.
**Steps held up** counts distinct downstream steps, even when several paths
reach the same step. With six or more matching requests, **Start review**
opens one request in the current view. It favors the owner of the blocked
step holding up the most work. A request may be unrelated to that blocker.
Opening it does not send a reply.

Without a confirmed blocker, **Most requests** offers to review one workspace
at a time, starting with the largest queue. This is a way to reduce switching,
not a measure of urgency. It works in **Open** or **Attention** with requests
across at least two workspaces, complete coverage, no search or workspace
filter, and a known workspace for every request. Otherwise Factory offers
the first request in list order.

On compact screens, selecting a question or using **Next** opens a preview
if it is the session's only pending request. For supported single-choice
questions, a host owner with workspace write access can select a label and
press **Reply**. Nothing is preselected. Factory rechecks the caller, session,
turn and full question, including the consequences, before sending once.
This shortcut accepts a narrow Claude **AskUserQuestion** form and simple
OpenCode forms with no opaque option values. OpenCode v1 stays in chat.
**Answer in chat** opens the native form for Other, dismissal and all other
requests. **Read options** always opens a read-only snapshot.

Closing the preview or pressing Escape does not submit a choice. Closing
cannot recall a reply already sent. **Request cleared. Answer not verified.**
means the request left the checked list without a matching, complete live
answer. Check the chat rather than resubmitting. Factory never retries.
Reading hides the message composer so repeated Escape presses won't interrupt
the agent. You can still answer in chat. Select **Message agent** to restore
the full composer and your unsent draft, even if the question has closed.
Paseo's native attention marker may remain visible while the composer is off.

When a request clears, that means Paseo
no longer lists it as pending, not that it was approved or the work is done.
The chat stays open. The count shows requests still in the current filter,
workspace and search, including any here. **Next** opens another matching
session in the original queue order. Check for remaining requests here first.
After the last request in the selected workspace clears, **Show other workspaces**
returns to the list without opening another chat. It appears in **Open** and
**Attention** when search is empty and other requests are visible.
If the session disappears, Factory cannot tell whether its request cleared.

The unfiltered **Open** view shows an operations brief beside the queue, or
inline after at most two requests on a phone. Select the blocker to inspect
its impact. A separate failed check or rejected review links to the affected
step before the next check or review. Progress counts operator acceptances
for that goal only. It does not confirm delivery.
Use **Inspect** to open a wait or error outside the visible workspace rows.
With a workspace selected and no search, **Open** shows only that workspace's
session brief, including any confirmed step links, not the overall goal
summary. **Show all errors** keeps the workspace selected.
The brief uses the current host pages, even without goals. When the goal book
reconnects, Factory stays in Sessions (Open by default) instead of reopening
Goals over your queue. An unsent edit can still reopen for review.

In Goals, press Enter in search to open the best match. Select a step to
inspect its owner, then use **Back to step** to return. If you hide the
sidebar item, Command Center cannot tell which screen is on top. Use Back
to return to a Factory screen that is still open.

## Follow an outcome

1. Use **New goal** (**+** on narrow screens) to write the outcome and
   acceptance criteria. **Choose leader session** searches this host by
   project, workspace or session. Choosing one creates the first step from
   the outcome and links that session when you save. Saving sends nothing.
   Alternatively, open a top-level session and choose **Context → Track this session**.
   Edit the suggested outcome and first step before saving. Both use the
   session title, and the saved text is visible across the owner account.
   Add acceptance criteria and confirm once to save all three records:
   goal, step and link.
   **Add step** records the reason and any prerequisites.
   **Link session** associates a visible agent without assigning it new work.
   To brief a leader, choose **Insert goal** in an empty chat prompt or
   new agent draft in an existing workspace. Goals belong to the host where
   you saved them. Use Factory on that host to brief a running session.
   In a different host's chat or an ordinary agent tab, a live update can
   close the picker if Factory cannot confirm the same recipient. Reopen
   it in the agent's own Factory view. On phones, tap the model to
   open agent settings. Review the outcome, criteria and existing attachments
   before sending. Insertion does not send, link the session or sync changes.
2. Record a blocker under **Record status**. **Goals** shows the decision,
   affected steps and independent work. Branches show one shortest path per
   affected step. Inspect the step for its other prerequisites and dependents.
   Dependencies stay within one goal; linked sessions can span workspaces.
3. **Record decision** returns the step to Planned when you save. It does
   not change the owner's status, answer pending approvals or resolve an
   independent failure. **Save decision** records only the answer.
   **Open chat** shows the current decision without changing the draft.
   Select **Context** for the full text.

   For a confirmed owner, check the session and workspace, then choose
   **Save & prepare message** to save and quote just the decision in the
   owner's empty draft. Factory never sends it. Existing text or attachments
   visible to this plugin prevent insertion. Factory cannot see other attachments.
   Review the draft and all attachments, then use Paseo's **Send** if you
   want to notify the owner. If Factory cannot confirm the save or session,
   check the step and draft before copying manually. Factory never retries insertion.
   **Refresh goal brief**
   fetches the latest target, criteria, decisions and revision for manual copying.
   A copied brief is a snapshot, not an updating reference.
4. Record **Done** with a specific artifact reference, then an operator
   check and review. Prerequisites need operator acceptance before checks.
   The meter advances on acceptance, not on a report or passing check.
   Counts exclude stale, waiting, failed and rejected steps. Operator
   acceptance does not prove delivery. Revising a goal requires a reason and evidence.
   Changes invalidate affected reviews, including downstream ones. Look
   in **History** for earlier evidence.

**Side chat** uses local records, not a language model. Try “What's running?”
or “What is blocking Payments ledger?” Check the focus before asking
“What's next?” Use **Reset focus** to start over. Select a source to inspect
it. Questions stay in the view, not in agent history or goal storage.

**Final reply** is separate and opt-in per check. The host reads up to eight
recent timeline entries from the linked session. It compares the final
settled message with the exact text you supply (up to 8,192 UTF-16 units).
The result identifies the turn and revision at check time. Changing the
source can clear the result and input. Recheck after changes. The entire
turn and its preceding boundary must fit in the eight entries. Except at
the start of history that leaves seven entries for the turn. Multiple
replies, errors, incomplete history and active turns cannot provide a match.
This checks text, not the truth of a claim, a file, CI, or delivery.

**Preview step** uses the same restricted read. A single final reply of
`factory-step: Check duplicate payments` can supply an editable title.
Review the title and dependency, give a reason and confirm before adding it.
Factory does not persist the conversation, expected reply or comparison.

## Access and retention

Goals belong to the screen's host and owner account. Reading requires
`daemon.manage` and `workspace.read`; editing also requires `workspace.write`.
Operator text, decisions, saved suggestion titles, evidence and links persist
in `goals.sqlite` in the host's plugin data directory. **Text is account-wide,
not workspace-private.** Do not enter secrets. Assignment IDs outside the
caller's active directory page are hidden, including in history. An invisible
link is not proof that no link exists.

After Paseo Back, reopen Factory within two minutes to recover an eligible
unsent edit on the same device. Factory keeps one draft in memory and checks
access again. This excludes session links, tracking, reply suggestions and
pending saves. Cancel discards the draft. Reloading the plugin clears it.

Saves use one revision per account and host. Edits to another goal can
refresh a draft but never submit it. If this goal changed, review the new
state before reapplying your change. If a link is hidden after tracking,
check the saved step instead of creating another goal. For an uncertain save,
check the original request instead of creating another. The log holds up to
64 goals, 128 steps per goal, 32 prerequisites per step, 2,048 events and
1 MiB per account. At the limit writes stop. There is no automatic deletion,
compaction or migration. Keep a backup before changing plugin versions.
Removing the UI is not a data erasure procedure.

## What the view covers

- One active directory page per online host, up to 200 sessions including
  background agents. Requires `workspace.read`. Paseo sorts by status priority,
  then newest creation time. Pending requests and errors flagged by Paseo
  precede newer running sessions. A host may omit background work.
- **Open** puts each request first, with its source and visible parent.
  In a long list, large workspaces show two sessions and name a waiting
  session if there is one. **Show more** expands that workspace. Search
  and the other filters include every match, even in collapsed workspaces.
  Activity timestamps do not set the order. Expand **Coverage** for details.
  Missing hosts, extra pages and invalid IDs can hide sessions. Uncertain
  parent or project links alone do not mean sessions are missing.
- Subscription events trigger at most one read per second per host.
  A 15-second refresh also checks
  for silent access changes and retries failures. Use Refresh to check sooner.
  The view is sampled, not atomic. A silent revocation can remain undetected
  until the next check. UTC read times use the client clock. A lost host
  closes its own chat. Account or access changes clear search and any
  workspace filter on the affected host.
- Elapsed time uses the reported active turn start, not session age. Waits can
  include background work. Legacy hosts may report only background counts.
  Parent labels link visible sessions on the same host and project. They
  do not prove dependencies. Idle and closed do not prove delivery.
- The directory, search and Side chat use session names and status metadata,
  not question titles, transcript text, command arguments or error logs.
  Factory uses question titles internally to detect changed requests.
  **Read options** rechecks access
  for a plain-text preview. While the selected question is open in chat,
  Factory can match a live Paseo response to one simple option in the checked
  form. After the request clears, **Paseo recorded** shows that label in the
  same detail only. A new request or turn in that chat stops the echo.
  It does not identify who answered or confirm delivery.
  Factory does not fetch history or save answers. The SDK addresses replies by
  agent and request ID, not by form version. The last read and submission
  are not atomic. A wait result alone cannot confirm the selected answer.

## Local checks

From the repository root with Node 24:

```sh
node --test paseo-plugin/test/*.test.ts
```

The tests use SDK fixtures and temporary SQLite databases, not a running
host. Type-check with `tsc -p paseo-plugin` and the Paseo 0.23.2 SDK, Zod,
React, React Native and Node declarations available. Paseo supplies runtime
modules. Also exercise the standalone copy on a disposable host: race two
saves, restart, narrow permissions, change a reply, and open a background
request from a phone without answering it. Confirm the parent turn and
pending request are unchanged.
With a draft in that chat, open **Read options** and test a single Escape,
a held Escape and repeated Escape presses. Repeat with a stale question.
Reopen **Message agent** each time. Check that the selected agent and draft
are unchanged and that Escape did not interrupt the turn.
