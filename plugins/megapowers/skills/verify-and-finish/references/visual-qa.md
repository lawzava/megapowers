# Visual and browser QA

Use this reference when verifying web pages, UI components, layouts, or
interactive browser flows. Static HTML, CSS, or unit-test inspection cannot
prove visual correctness or runtime interaction.

Inspect the rendered label and fit for copy edits. For a disposable demo,
drive the interaction and inspect its result. Always meet project gates and
clean up sessions and servers you started.

## Release and full visual QA

1. **Run against the real build:** open the rendered app in a real browser
   (such as a local dev/preview server or staging URL), never a mocked DOM
   snapshot alone. Confirm the build revision or route matches the change.
2. **Exercise realistic journeys:** walk the affected user flow end to end
   (navigation, form submission, state persistence across reload, keyboard focus
   and escape handling), including reachable empty, loading, error, and
   permission-denied states.
3. **Check responsive breakpoints:** inspect at mobile (`375px`), tablet
   (`768px`), and desktop (`1440px`) widths, or the project's documented
   breakpoints. Check horizontal overflow, clipped text, overlapping controls,
   broken contrast, and z-index/modal layering.
4. **Inspect runtime diagnostics:** check the browser console and network panel
   for uncaught exceptions, hydration mismatches, failed requests (`4xx`/`5xx`),
   missing assets, and layout shifts. Zero console errors on the exercised flow
   is the default bar unless documented otherwise.

### Capture and preserve evidence

- Save before-and-after screenshots or recordings outside the working tree
  (under `$TMPDIR` or the agreed artifact directory), named by route and
  viewport width, so reviewers can inspect them without reading the diff.
- Report exact routes, viewports, test accounts or seed states, and any flows
  not exercised.
- Report reproducible bugs. For an in-scope fix, first capture the failure
  with a regression test or repeatable check.
