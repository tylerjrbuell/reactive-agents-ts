---
"@reactive-agents/reasoning": patch
"@reactive-agents/tools": patch
---

Fix three live-trace root causes in the reasoning kernel and tools layer:
- Protect all tool results from the immediately preceding assistant turn in `observationMaskingStage` regardless of parallel batch size, and gate eager masking of modest (`<= 4000` char) recent outputs on context pressure (`< 50%`).
- Gate `"You have tool results above..."` guidance on having at least one successful (`ok === true`) tool result, preserve `systemPrompt` prefix stability on `exit-gate-answer-turn`, enforce once-only `deny-once` on `dispatcher_early_stop`, and align kernel terminal `verifier-verdict` with runtime on `dispatcher_early_stop` / abstention exits.
- Tighten `shell-execute` parameter descriptions (-21.7% `input_schema`, removing JSON braces from `background`), clarify empty-arguments `{}` validation errors with the exact required JSON shape, and route first missing-parameter validation errors (`notExecuted + argumentRejected`) to `tool-recovery:retry` instead of `tool-recovery:switch`.
