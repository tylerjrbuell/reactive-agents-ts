---
"@reactive-agents/runtime": patch
---

Delegation accounting: a failed sub-agent that reported no usage now marks the parent's cost incomplete (`costComplete: false`, spend is a lower bound) instead of silently reading as complete, on the spawn-agent and local-agent paths. The receipt's `toolCallStats` no longer count a delegated child's merged ledger entries as the parent's own calls, so one successful spawn-agent call is `{ ok: 1, failed: 0 }` and the verdict is `tool-grounded` even when the child's own call ids collide with the parent's.
