---
"@reactive-agents/tools": minor
---

**Breaking (types):** `ParameterJsonSchema.type` is now optional, because a file-content parameter carries `anyOf` in its place. Migration: code that reads `.type` must handle `undefined` (check `anyOf` instead).

Built-in tool schemas now pass the provider schema normalizer as written, so a default `withTools` agent no longer logs `tool-schema-repaired toolName=file-write` on its first run. `toParameterJsonSchema` emits a `semantic: "file-content"` parameter as an `anyOf` over string, object, array, number and boolean, not as a JSON `type` array. It also gives an object parameter (or object array items) without a declared shape `properties: {}`. Providers receive the same schema as before: these are the exact forms the normalizer used to produce by repair. Tool behavior and parameter names are unchanged. The same projection serves `defineTool` tools, so their object parameters no longer trigger the repair warning either. New exports: `FILE_CONTENT_ANY_OF`, `FileContentBranch`.
