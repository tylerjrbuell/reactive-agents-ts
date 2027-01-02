---
"@reactive-agents/llm-provider": minor
---

Add Vercel AI SDK 7 (`LanguageModelV4` / `ProviderV4`, `specificationVersion: "v4"`) bridge support in `@reactive-agents/llm-provider` while preserving `LanguageModelV3` (AI SDK 6) support.

- Added `AiSdkLanguageModelV4` and `AiSdkProviderV4` structural types and exported them from `@reactive-agents/llm-provider`.
- Added V4 `SharedV4FileData` tagged file-part encoding (`{ type: "data", data }` / `{ type: "url", url }`) alongside V3 raw `string | URL` encoding, and `"interrupted"` unified finish-reason support.
- Updated optional peer dependency `@ai-sdk/provider` to `^3.0.0 || ^4.0.0`.

### Breaking Changes

- **Retired EOL `LanguageModelV2` (AI SDK 5, EOL Dec 31, 2026):** Removed `AiSdkLanguageModelV2`, V2 flat-usage/string-finish-reason branches, and `"v2"` spec support from the `ai-sdk` bridge. Passing a `specificationVersion: "v2"` model now fails with an `LLMError` directing callers to `@ai-sdk/*` packages implementing `LanguageModelV3` (AI SDK 6) or `LanguageModelV4` (AI SDK 7).
