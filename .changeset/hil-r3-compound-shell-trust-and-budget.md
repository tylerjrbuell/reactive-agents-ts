---
"@reactive-agents/core": minor
"@reactive-agents/tools": minor
"@reactive-agents/runtime": patch
"@reactive-agents/ui-core": minor
"@reactive-agents/cortex": minor
---

Fix the compound-shell `[Approve once]` approval UX trap, align `/tmp` scratch path policy, and eliminate Turn-0 `schemaBudget` overrun in Cortex `auto` mode:

- **Single-source compound shell decomposition & trust suggestions (`@reactive-agents/tools`, `@reactive-agents/core`, `@reactive-agents/runtime`)**: Added `classifyShellCommandSegments` and `suggestTrustGrantsForRequest` reusing `splitTopLevelSegments`, `classifyShellCommand`, `hasInlineEvalFlag`, and `checkSafeFloor`. Extracts runner-aware 3-token prefixes (`bun run <script>`, `npm run <script>`, `pnpm run <script>`, `yarn run <script>`, `gh <noun> <verb>`, `rax <noun> <verb>`) and 2-token prefixes (`bun test`, `cargo <subcmd>`, `git <subcmd>`), emits multi-grant bundles for multi-runner chains, offers session-only `shell-exact:` fallbacks for complex non-lethal shell syntax (enforced in `validateTrustTarget`, `TrustGrantStore`, and sub-agent trust narrowing), and strictly keeps Safe Floor chains `Approve once`-only.
- **Aligned `/tmp` scratch policy (`@reactive-agents/tools`)**: Shared `isTmpScratchPath` and segment-ordered `collectTmpScratchTokens` between `classifyShellCommand` and `checkShellPaths` so `/tmp` scratch redirects, `mkdir`, and reads of paths created in the same command or under `/tmp/rax-` succeed consistently while unrelated `/tmp/` paths, `/etc/passwd`, `..` traversals, and credentials stay denied.
- **Unified compound approval split UX (`@reactive-agents/ui-core`, `@reactive-agents/cortex`)**: Removed the `SHELL_CHAIN_PATTERN` bailout, wired server-authoritative `suggestedGrants` and multi-grant `grants[]` persistence across chat/run approval APIs and `CortexApprovalCard` / `ApprovalSplitActions`, and verified `calls_used` increments on compound reuse.
- **Zero Turn-0 `schemaBudget` overrun (`@reactive-agents/tools`, `@reactive-agents/cortex`)**: Tightened pinned built-in and `cortex` tool descriptions (`6542 → 4734` tokens on Turn 0, `-1808` tokens) and added tier-calibrated `auto` / `answer-for-me` default `schemaBudget` (`5200` local, `6000` cloud, honoring explicit `rawConfig.tools.schemaBudget`) so all 16 `auto` tools ship with `allocation.overrun === 0`.
