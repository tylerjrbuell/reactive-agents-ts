---
"@reactive-agents/core": patch
"@reactive-agents/judgment": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
"@reactive-agents/ui-core": patch
"@reactive-agents/cortex": patch
---

v0.24.0 Wave 3: Honesty, Guard Precision & Local-GPU Contention:

- Unify `fabricationGuard` resolution between `run-started` config snapshots (`execute-run-config.ts`) and in-loop checks via `resolveFabricationGuardMode` (#656).
- Strip `file-read` `cat -n` line-number gutters and range-read envelope metadata before numeric measurement grounding (#641).
- Detect honest reports of failed or empty tool results in the terminal verifier (`reportsToolGap: true`), carry that typed fact onto `TrustReceipt`, and omit the blame flag in `answerFlagOf` while keeping invented answers flagged (#648).
- Disable observation-only `priority: "shadow"` judgment asks by default on local Ollama backends to prevent GPU contention with the main model, with `ollama.allowShadow: true` opt-in (#613).
- Omit the `"reply with peer.reply"` instruction from Cortex `peer.send` headers when `awaitReply` is `false` so handoff cards no longer display `"Reply requested"` (#654).
