---
"@reactive-agents/reasoning": patch
---

A reply that starts with real content and then loops until it ends is now rejected as degenerate repetition.

The `output-not-degenerate-repetition` verifier check scored only the whole answer, so a real opening diluted a loop that ran to the end: two recorded loops shipped as successful answers (repeated shares 0.897 and 0.786, under the 0.90 bar). The check now also scores the last 1,000 words on their own against the same 0.90 threshold, and either score crossing it fails the run. Answers of 1,000 words or fewer get the same verdict as before. Over 865 recorded final answers, the new score rejects only the three known loops; the highest legitimate tail score is 0.397. `DegenerateRepetitionResult` gains `tailRepeatedShare`.
