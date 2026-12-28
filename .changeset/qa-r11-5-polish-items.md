---
"@reactive-agents/tools": patch
"@reactive-agents/cortex": patch
"@reactive-agents/trace": patch
"@reactive-agents/diagnose": patch
---

QA Round 11 polish items ahead of v0.24.0:

- **Single-token shell grant suggestions (`@reactive-agents/tools`)**: Offer scoped `shell-exact:` grant suggestions for safe informational-flag interpreter/runner commands (e.g. `python3 --version`, `node -v`) and paused read-only single-token commands while preserving the Safe Floor for lethal, exfil, inline-eval, and bare-interpreter invocations.
- **Cortex UI polish (`@reactive-agents/cortex`)**: Deduplicate redundant failed pre-start `spawn-agent` retry pills while preserving error details in `SubAgentSessionSheet`, anchor multi-approval toasts cleanly inside the left sidebar footprint on `/chat` and `/autonomics` so bottom-right receipts and actions are never occluded, and prevent horizontal clipping of Inspector tabs (`Tool Surface`, `Receipt`, `Ledger`) at `1280×720`.
- **Deterministic offline-tool attribution (`@reactive-agents/trace`, `@reactive-agents/diagnose`)**: Map unrecovered offline/network-unavailable tool errors (`ENOTFOUND`, `ECONNREFUSED`, `fetch failed`, `network`, explicit offline errors) with honest model abstention to `environment:offline-tool-unavailable` instead of `unattributed`.
