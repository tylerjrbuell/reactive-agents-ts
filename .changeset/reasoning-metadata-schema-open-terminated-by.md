---
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

`ReasoningMetadataSchema` now decodes every run result. `terminatedBy` accepts any string, so budget-limit terminal values no longer fail to decode, and the schema declares every metadata key a strategy emits, pinned by a test against the reserved relay keys. No change to public returns; results that previously failed schema decoding now pass.
