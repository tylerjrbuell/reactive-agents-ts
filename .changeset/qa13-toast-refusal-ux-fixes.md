---
"@reactive-agents/cortex": patch
---

Propagate structured policy-refusal metadata (`policyRefused`, `failureKind`, `terminatedBy`) onto failed Cortex WebSocket terminal events (`AgentCompleted` / `TaskFailed`) and broaden the `run-toast` fallback regex so expected read-only posture refusals never fire a red crash toast. Also verify `data-testid="receipt-checks-panel"` on deterministic check receipts and display a quiet inline `"Outside workspace — approve once only"` note on approval cards when outside-workspace writes omit the split-grant menu.
