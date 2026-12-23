---
type: ablation
status: complete
created: 2026-12-23
tags: [ablation, thin-harness, wave-4-1, item-315, underpowered]
---

# Ablation: Wave 4.1 `thinHarness()` vs default re-gate (Item 315)

- **Verdict:** `UNDERPOWERED` (`rax eval gate --report merged.json --baseline ra-thin --candidate ra-default`).
- **Decision:** Keep `thinHarness()` opt-in and keep default-on scaffolding switches enabled. `UNDERPOWERED` is not evidence of no effect, and no tier showed a regression for `ra-default` over `ra-thin` (`cogito:8b`: +4.4pp, −1.5% billed tok, −35.2% latency; `qwen3:4b`: inconclusive due to 120s wall timeouts on `h3-todo-heavy` 3/3 in `ra-thin` and `h3-plan-only` 1/3 vs 2/3, but −16.5% gate billed tok and −34.2% latency).
- **Cost:** `$0.00` (local Ollama `cogito:8b` and `qwen3:4b` only).
- **Full report & raw JSON:** `wiki/Research/Harness-Reports/2026-12-23-h3-thin-harness-regate/README.md`.
- **Ledger:** `wiki/Research/Harness-Reports/improvement-ledger.json` (94 entries).
