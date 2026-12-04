# PR body

Write the description for a reviewer who has two minutes. Follow the
repository's pull request template when it has one; this guide fills gaps.

## Summary

Lead with what changes for the user or caller, in one or two sentences. Then
show the change in its smallest visual form: a short call tree, file tree,
before and after snippet, or Mermaid diagram. Skip the visual when one
sentence already says it.

## Verification proof (automated 80%)

After the summary, show first what automation already proved, before and after
for each claimed behavior:

- the command or user journey you ran, and its result on each side;
- the commit the evidence belongs to, and the risk tier if the repository
  assigns one;
- visual before and after artifacts, or shadow or differential replay results,
  when the change has them;
- the independent or cross-vendor review verdict and any open finding;
- what the evidence does not cover, such as deployment, other platforms, or
  load.

For a change to a user interface or to stateful behavior, attach verification
artifacts a reviewer can judge without reading the diff: a screenshot or
recording of the driven journey, and for a state change a small state diagram
or transition table from the user's point of view.

Link saved logs or screenshots instead of pasting long output. Keep secrets,
private hosts, and raw agent transcripts out of the body.

## Load-bearing surface (human 20%)

Name the 2 to 5 invariants, state transitions, or sensitive paths that need
human judgment, each with its file and line. Leave the rest to the proof above.

## Merge risk

State whether merging is a two-way door (a revert fully undoes it) or a
one-way door (data migration, published artifact, external message, deleted
state). For a one-way door, name the blast radius: who or what is affected and
how you would recover. Name the reviewers or checks the risk needs.

## Scope

List anything the change does not do that a reader might expect, and any
follow-up work. Mention unrelated problems you noticed instead of fixing them
in this pull request.

Opening, editing, or commenting on a pull request is an outward write: follow
`safe-effects` for the destination and wording.
