---
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

Add regex/JSON-escape-tolerant fallback search and deterministic JSON/NDJSON `filter` and `aggregate` modes to `recall`, upgrade oversized spill preview banners with a compact JSON dataset hint, and prevent terminal verifier / trust-receipt grading from certifying `verified: true` / `tool-grounded` when spilled tool observations were never inspected.
