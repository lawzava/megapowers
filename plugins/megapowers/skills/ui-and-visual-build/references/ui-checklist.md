# UI build and visual verification checklist

## Pre-ship visual checks

1. Render supported widths (e.g. `375x812`, `768x1024`, `1440x900` for a
   responsive release) and reachable states. Check overflow and clipped text.
2. Tab through all interactive controls with keyboard only; verify focus order
   and Escape/Enter behavior on modals and menus.
3. Check browser console and network tab for uncaught exceptions, React/Vue
   hydration warnings, or failed asset/API requests.

## Canonical state-coverage example

```text
Screen: BillingInvoices
- Tokens: reused --surface-1, --text-primary, Button(variant="primary")
- States verified: loading skeleton, 0-invoice empty CTA, 500 error + retry
- Viewports: 375px (no overflow), 768px, 1440px; 0 console errors
```
