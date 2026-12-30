---
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

Path C Wave 3c:
- Wire deterministic `evaluateCheck` producers into trust receipt assembly (`packages/runtime/src/engine/finalize/derive-checks.ts`) so verified tool-using runs truthfully grade `tool-grounded` while fabrications, stale/missing files, failed/refused/empty calls, and 0-tool claims stay capped.
- Close the 0-tool `action-required` exit gate and verifier `action-success` hole, and add reactive underscore-to-slash prose/fenced-JSON tool-call repair hints (zero prompt tokens added on native tool calls).
- Isolate ephemeral benchmark working directories under short `os.tmpdir()` (`ra-bench-` prefix) with clean teardown and zero-token G1 / `cr-mcp-schema` regression pins.
