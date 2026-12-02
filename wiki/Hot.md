---
aliases: [Recent Context]
tags: [meta, session-start]
updated: 2026-12-01
---

# Hot (Recent Context Cache)

**Purpose:** last-session state. Read first. ≤500 words. Older entries live in `wiki/Log.md`.

**Terms:** speak the ratified ontology ([[2026-12-01-reactive-agents-ontology]]): harness, kernel, kernel capability (not "phase"), lifecycle phase, run > pass > iteration, exit gate.

---

## 2026-12-01 — on `dev` (unpushed; v0.20 release held)

- **Next:** release v0.20.0 (gates, release docs, ask owner before tag), then the public framing audit for the adoption campaign.
- **Allocator A/B rerun:** gate OPT-IN (+8.9pp, billed -42%, no task veto; [[2026-12-01-tool-schema-allocator-ablation-rerun]]). Owner decision: tool disclosure default is per tier, `auto` on local/mid and `discover` on large/frontier (`defaultToolDisclosureMode`). Index stubs count toward the budget; a compact success stays compact.
- **Landed:** real-time run control (pause/stop cut the model call, only terminate cuts a running tool; events on bus and `runStream`); providers abort HTTP on interrupt; `withTools({ additionalRoots })`; discover-tools stays within the schema budget; open-work finishing check; per-call context attribution; MCP secret redaction; channel narration acks; Gemini schema sanitizer; memory capability-claim filter; public ontology rollout.
- **Open after release:** unify tier-less default (kernel-direct gets `discover`, runtime gets `auto`); export tools `expandHome` (runtime copies it); gate rationale wording; stub path untested by any A/B task.

## 2026-11-12 — on `dev` (77 commits today)

- **Security pass:** shell sed/awk/find escapes closed, SSRF guard covers IPv6 mapped/NAT64/6to4 forms, one shared redaction list (exporter, logger, trace), owner-only file modes, CI actions pinned by SHA, Cortex asks before risky tools by default (opt-out), channels fail closed without `accessControl`, root test preload strips provider keys (`REACTIVE_AGENTS_TEST_LIVE=1` opts out).
- **Cortex UI:** config popover and slash menu, live goal/loop output, channels + Gateway overview, voice fixes, structured `request_user_input`, web-search keys. Detail in `wiki/Log.md`.
- **Channel routing:** `ChannelRouter` slice one, SessionBridge lifecycle, RouteMeter, `withChannels` routes, single consumer, history hygiene, Cortex channel hub H1 (server slice). Owner reports real Telegram verified. Spec: [[2026-11-12-channel-routing]]; decisions [[2026-11-12-channel-routing-decisions]]; trace diagnosis [[2026-11-12-telegram-gateway-trace-diagnosis]].
- **Kernel:** retrieval tools no longer count as landed side effects; iteration-0 satisfiability abstains when only read-only tools are visible.
- **Chat tool intent** is capability-based (`b64f9855b`); `.withToolIntent` takes capability (default), message or a classifier; wording regex deprecated.

## Open

- **Hub H2 (UI) and chat-session targets:** [[2026-11-12-chat-session-channels]]. Owner chose owners-only, queue mid-turn, hold approvals for Cortex, full hub first.
- **Ablations pending** for three default changes (`bun run gate:check` before pushing defaults).
- **Framework gaps:** `defineTool` `mutatesExternalState` option, durable router store, self-target shorthand, sub-agent web-search key inheritance, `RouterStatus` per-channel error.
- **Security leftovers:** DNS-rebinding pinning, MCP read-only marking, signal-mcp SDK bump, ra-test-traces leak.
- **Unconfirmed:** live browser checks (Playwright was down). 229 changesets pending.
- **Owner decisions:** [[2026-11-12-open-owner-decisions]]; design specs [[2026-11-12-cortex-workflows]], [[2026-11-12-plugin-system]].

## Standing traps

- **Stale dist:** `bun rax cortex` loads `apps/cortex/dist`; run `bun run build:apps` or use dev mode.
- **Build order:** channels type-checks against gateway's built output.
- **`packages/reasoning` exports `dist`:** rebuild after `src` edits.
- **Sources:** `wiki/Architecture/Specs/09-UNIFIED-PROGRAM.md`, `wiki/Architecture/DEBT-REGISTER.md`, `AGENTS.md`, `.agents/MEMORY.md`.

## Earlier

- 2026-11-05: Plan 9 Phase 1 closed; wardens became a plugin. See `wiki/Log.md`.
