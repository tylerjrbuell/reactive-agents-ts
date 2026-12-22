---
"@reactive-agents/runtime": patch
"@reactive-agents/reasoning": patch
---

Structured output is truthful. A final answer that is valid JSON but breaks the output schema on a value it provided (for example an out-of-enum member) now returns `objectError` naming the path instead of being rewritten by extraction. Any result with `objectError` is `success: false`, `outcome: "failed"`, with `receipt.verifierVerdict: "reject"`, on `run()` and `runStream()`. Validation errors name the field path (`object.evidence: is missing`) and JSON Schema enum errors read `must be one of a|b|c`.
