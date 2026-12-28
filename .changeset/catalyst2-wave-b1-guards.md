---
"@reactive-agents/reasoning": patch
"@reactive-agents/runtime": patch
---

Simplify kernel guard rails (Catalyst 2.0 Wave B-1):
- Remove prose-inferred `requiredTools` nomination (`nominateRequiredTools`, `owed-tools`, `requested-write`, `owed-tool-pinned` pinning) and pre-loop LLM tool classification (`setup/classifier.ts`, `classifier-bypass.ts`), while preserving explicit `.withRequiredTools({ tools: [...] })` enforcement and keeping `classifyToolRelevance` and `requiredTools.adaptive` as deprecated no-ops for backward compatibility.
- Collapse distinct-command `repetitionGuard` carve-outs, `manage-agents-guard`, and `loop-detector`/`loop-guidance`/`loop-resolution` sprawl into a single deterministic exact-`(tool, canonicalArgs)` / zero-yield stall detector with bounded soft-nudge and clean runaway circuit termination. Distinct sequential `shell-execute` commands and multi-file reads/edits are never blocked.
