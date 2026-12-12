---
name: ui-and-visual-build
description: "Build or redesign frontend UI components, layouts, and interactions using one grounded design system, full states, and visual QA. Not for backend APIs."
---

# UI and Visual Build

Reuse the existing design system. In a blank project, define one from a
coherent visual reference. Keep one documented system throughout.

## Ground layout and hierarchy

- Inspect existing theme tokens, typography, spacing scale, and component
  primitives first; reuse them instead of hardcoding colors or pixel overrides.
- Avoid generic dark gradients, neon glows, glassmorphism, decorative cards
  without data, and cluttered multi-CTA headers. Keep one clear primary CTA
  per screen or dialog.
- Design for real content lengths: long names, zero items, ten thousand items,
  missing avatars, and narrow mobile viewports (`375px`, `768px`, `1440px`).

## Cover reachable states

A static badge needs no request lifecycle. For a local seating mockup,
exercise seat selection and label availability as simulated. Before adding
shared bookings, define who can reserve seats, how to prevent double bookings
and how to recover a failed reservation. Test and review those guarantees.

For accessibility, use semantic markup, visible focus, keyboard navigation, labels
and WCAG AA contrast. For a live request, cover applicable states:

1. **Loading:** skeleton or non-jarring progress state without layout shift.
2. **Empty:** clear explanation and single next action.
3. **Error:** actionable message with retry path, preserving user input.
4. **Disabled and pending:** prevent double-submit on async mutations.

## Verify in a real browser

Static builds and unit tests do not prove layout, overflow, or runtime
rendering. Inspect the live result and drive changed interactions. For shipping
screens, use the [visual build checklist](references/ui-checklist.md).
