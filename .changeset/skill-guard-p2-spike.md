---
"@reactive-agents/memory": patch
---

Add the unwired Proposal P2 skill write/retrieve safety guard spike (`SKILL_GUARD_RULESET`, `evaluateSkillGuard`, `evaluateSkillGuardEffect`, `toSkillGuardTraceMetadata`, and Effect Schemas) to `@reactive-agents/memory`. The guard is purely deterministic (zero LLM tokens), deep-frozen / learner-immutable, and not wired into live Runtime paths in this release (scheduled for Step-3+ follow-up wiring).
