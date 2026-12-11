---
name: ui-and-visual-build
description: "Build or redesign frontend UI components, layouts, and interactions using one grounded design system, full states, and visual QA. Not for backend APIs."
---

# UI and Visual Build

Ground every screen in the repository's existing design system and tokens
before writing markup or CSS. Never invent a parallel styling system or
generic AI aesthetic.

## Ground layout and hierarchy

- Inspect existing theme tokens, typography, spacing scale, and component
  primitives first; reuse them instead of hardcoding colors or pixel overrides.
- Avoid generic dark gradients, neon glows, glassmorphism, decorative cards
  without data, and cluttered multi-CTA headers. Keep one clear primary CTA
  per screen or dialog.
- Design for real content lengths: long names, zero items, ten thousand items,
  missing avatars, and narrow mobile viewports (`375px`, `768px`, `1440px`).

## Cover every interaction state

Every view or component must handle:

1. **Loading:** skeleton or non-jarring progress state without layout shift.
2. **Empty:** clear explanation and single next action.
3. **Error:** actionable message with retry path, preserving user input.
4. **Disabled and pending:** prevent double-submit on async mutations.
5. **Accessibility:** semantic HTML landmarks, visible focus rings, keyboard
   navigation, labels for every input/icon button, and WCAG AA contrast.

## Verify in a real browser

Static builds and unit tests do not prove layout, overflow, or runtime
rendering. Before claiming UI work complete, exercise the live rendered view
across target viewports, check console and network errors, and capture fresh
visual evidence (see [visual build checklist](references/ui-checklist.md)).
