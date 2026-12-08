---
"@reactive-agents/reasoning": minor
---

The framework no longer ships a zod dependency path (issue #309, GHSA-mrhx-c7xc-m3w5). `zod-to-json-schema` was a hard dependency that pulled zod 3.x, which `npm audit` flags. It is now an optional peer. A Zod 4 schema converts through zod's native `toJSONSchema`; a Zod 3 schema converts through `zod-to-json-schema`, which you install next to zod 3. If neither is available the structured-output contract degrades to prompt and heal, as it already does for other vendors without a JSON Schema emitter.
