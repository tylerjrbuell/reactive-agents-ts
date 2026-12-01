---
"@reactive-agents/reasoning": patch
---

A `max_tokens` stop no longer buys a near-whole-context follow-up call, and a looping reply no longer ships as the answer.

- **Bounded escalation.** After a think call stops on `max_tokens`, the retry's output budget is 4 x the cap that truncated (the larger of the reported output tokens and the tier's think budget), at most 64,000. Before, it was a flat 64,000, clamped only by the room left in the context window: a 1,200-token truncation on a 32K-window local model bought a 32,090-token retry. The later recovery turns keep the bounded budget. New exports: `escalatedOutputBudget`, `MAX_TOKENS_ESCALATION_FACTOR`, `MAX_TOKENS_ESCALATION_CEILING`.
- **Degenerate repetition is rejected.** The terminal verifier has a new always-on check, `output-not-degenerate-repetition`. An answer of 300+ words where 90% or more of its 8-word runs repeat earlier text verbatim is a generation loop, so the run fails honestly instead of reporting success. Ordinary code, docs, prose and JSON data score far below the threshold.

Found in the 2026-11-30 coding spike: qwen2.5-coder:7b repeated one block for 13,521 tokens, and that 46 KB loop was reported as a successful answer.
