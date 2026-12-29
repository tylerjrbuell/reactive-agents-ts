---
"@reactive-agents/core": patch
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/trace": patch
"@reactive-agents/runtime": patch
---

Safer tool refusals, spills and receipts; six unused harness flags retired.

Policy-refused tool calls now carry `failureKind: "refused"`. Tool results over 16 KB spill under `<fileRoot>/.rax/runs/<run>/obs/` and the model sees the exact path, never a marker. Result previews keep the line range, next offset and full size. Distinct `recall` reads count as progress. Read-only `awk` now works inside the file root, and `awk` outside it stays refused. Receipts use a three-state check (`verified`, `unverified`, `failed`) and no longer inflate confidence: only a verified check reaches `tool-grounded`.

The flags `finalTurnThinking`, `parallelToolHint`, `budgetAnswerTurn`, `autoTick`, `bookkeepingRefund` and strategy auto-switching no longer change behavior; the config fields stay as documented no-ops.
