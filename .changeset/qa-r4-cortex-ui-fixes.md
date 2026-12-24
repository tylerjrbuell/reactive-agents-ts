---
"@reactive-agents/cortex": patch
---

Cortex release-QA fixes for worst-case populated desks:

- Lab, Agents: a very long unbroken agent name now wraps inside its row, so Run, Pause, Use in Builder, Edit and Export stay reachable. The same fix covers long names on the Reflexes tab, the Team tab and the Inspector title (the close button no longer overlays it).
- The New chat and Chat settings dialog keeps Cancel and Create pinned below a scrolling body.
- Lab Builder on a short, narrow window (about 1024x768) caps the "Run this agent" panel so it no longer covers the form and section nav.
- Two or more pending approvals collapse into one "N approvals need you" toast that links to the first, instead of a stack covering the composer and Inspector. Nothing is approved by the summary.
- Chat session names in the rail show their full text on hover.
- What's new has a v0.24.0 entry, and when notes are a fallback the modal labels them with their own version instead of the running one.
- A desk started with `REACTIVE_AGENTS_CORTEX_DIR` (or a `dataDir`/`dbPath` option) now keeps its run ledger in `<data dir>/runs` by setting the framework's `REACTIVE_AGENTS_RUNS_DIR` when you have not, so Autonomics and Inbox no longer list other instances' agents as external. The default per-user desk still reads `~/.reactive-agents`.
