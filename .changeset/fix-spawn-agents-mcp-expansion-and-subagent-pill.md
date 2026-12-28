---
"@reactive-agents/tools": patch
"@reactive-agents/runtime": patch
"@reactive-agents/cortex": patch
---

Expand MCP server names and auto-hydrate lazy MCP servers inside `spawn-agent` / `spawn-agents`, clamp and deduplicate Cortex `Sub-agent` error pills, and enforce an explicit Offer vs. direct-apply truthfulness contract with polished Offer Cards.

- **`@reactive-agents/tools`:** `ToolService` exposes optional `hydrateLazyMCPServer(serverName, opts?)` backed by `LazyMCPHydrator` and budget-neutral `ToolPolicyGate` pre-checks.
- **`@reactive-agents/runtime`:** `spawn-agent` / `spawn-agents` automatically expand MCP server prefixes (`"<server>"` / `"<server>/*"`) to permitted loaded tools (preserving monotonic `child ⊆ parent` ceilings without forcing every server tool into `requiredTools`), transparently auto-hydrate registered lazy MCP servers when requested, and emit concise bounded missing-tool errors.
- **`@reactive-agents/cortex`:** Failed `spawn-agent` / `spawn-agents` calls render as a single 1-line compact pill (`<= 44px` height, deduplicated) with full error details in `SubAgentSessionSheet` on click; the in-chat `cortex` tool explicitly distinguishes pending offers (`applied: false`, `offered: true`, `status: "pending_user_confirmation"`) from direct mutations (`applied: true`, `status: "applied"`); and `OpOfferCard` removes `<fieldset>`/`<legend>` border strike-through, replaces internal schema descriptions with user-facing copy, renders known enum fields like `theme` as selectors/pills, and styles `Dismiss` as a subtle secondary button.
