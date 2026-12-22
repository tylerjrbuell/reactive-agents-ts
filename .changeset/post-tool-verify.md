---
"@reactive-agents/tools": minor
---

Add opt-in, zero-token deterministic `postToolVerify` hook (`PostToolVerifyGate`, `createPostToolVerifier`, `makePostToolVerifyLayer`, `createJsonFileVerifier`) at the `ToolService.execute` boundary. Default off with zero overhead; supports `"fail"` (structured verification failure with `reason` and `suggestion`) and `"warn"` (non-failing `[postToolVerify warning]` note) outcomes with fail-safe error handling.
