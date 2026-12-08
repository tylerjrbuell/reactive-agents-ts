---
"@reactive-agents/reasoning": patch
---

A sub-agent result (`spawn-agent`, `spawn-agents`) is no longer cut to a short "compressed preview" in the parent's context. Each child's final answer now arrives whole while all answers fit a quarter of the context window; past that, each answer is shortened to its share with an explicit "[truncated: showing N of M chars]" marker. Detection keys on the result's shape, not a tool name. Results from every other tool compress exactly as before.
