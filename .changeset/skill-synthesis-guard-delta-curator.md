---
"@reactive-agents/memory": patch
"@reactive-agents/reactive-intelligence": patch
"@reactive-agents/runtime": patch
---

Learned skills are now checked by the skill guard at synthesis, before the skill store.

`guardSynthesizedSkill` (reactive-intelligence) runs the zero-token skill guard on a synthesized skill and returns structured rule ids, findings and a trace payload on a block. The run's learning step calls it before storing a learned skill and records a `skill-guard-blocked` entry when it blocks. `@reactive-agents/memory` also adds `curateMemoryDeltas`, a zero-token helper that turns run facts into deduplicated, guard-checked memory entries. Memory flush behavior is unchanged.
