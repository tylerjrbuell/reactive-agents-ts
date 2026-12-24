---
"@reactive-agents/tools": patch
---

Tool-call healing now folds flat top-level fields into a tool's sole object-typed parameter (for example `{ op, botId }` becomes `{ op, input: { botId } }`) before input validation drops the undeclared keys. Existing values in the object are never overridden, and ambiguous schemas (zero or several object parameters) are left unchanged.
