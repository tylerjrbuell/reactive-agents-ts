---
"@reactive-agents/cortex": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
"@reactive-agents/trace": patch
---

Path C Wave 8c Tier B gauntlet root-cause fixes:
- Cap Cortex short-horizon `auto` Turn-0 visible tool surface at `<= 10` tools (`<= 11` with subagent tools), deferring secondary built-ins behind `discover-tools`, and omit `activate-skill` / `load_mcp_server` when 0 skills or lazy MCP servers are configured.
- Align kernel and runtime so `harness_deliverable` terminals with a rejected terminal verifier verdict (`verified: false`, e.g. `output-is-model-authored`) emit `status: "failure"` and preserve `outcome.verifierVerdict`.
- Reactively set `toolChoice: "required"` on local/Ollama retry turns immediately after a missing-required-param empty-`{}` tool call refusal without affecting Turn 0 or `promptPrefixHash`.
- Scope `prefix-hash-drift` trace-lint checks strictly per `runId` so multi-agent parent/child runs with distinct system prompts do not false-positive.
