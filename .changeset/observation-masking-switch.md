---
"@reactive-agents/reasoning": patch
---

Add an opt-in harness switch, `observationMasking`, that shrinks the thread with zero model calls.

With `{ enabled: true }`, the kernel projector keeps the newest `keepRecentToolResults` executed tool results (default 4) verbatim. Each older result longer than `minCharsToMask` (default 400) becomes one line, `[observation masked: <tool> returned <N> chars / <L> lines; ref <ref>]`, plus a `recall` pointer when `recall` is offered and the ref is recallable. Control and meta tools, failed or refused calls and results with media parts are never masked. The system prompt is untouched, so the cached prefix stays byte-identical. The trace marks masked messages with `projection: "masked"`.

Default OFF pending an ablation; with the switch absent or `enabled: false`, projections are byte-identical to before. Set it through `HarnessConfig.observationMasking` (no env flag).
