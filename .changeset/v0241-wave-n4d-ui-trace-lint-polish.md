---
"@reactive-agents/cortex": patch
"@reactive-agents/trace": patch
---

Wave N-4d UI & trace lint polish:
- Tighten Bot Home empty-state vertical rhythm under `@media (max-height: 780px)` so all 3 starter chips clear `[data-testid="floating-running-pill"]` by `>= 12px` at `1280×720` with the Inspector open.
- Resolve One Log `session_entries` `seq`/`runId` in `GET /api/chat/sessions/:sessionId/turns/:turnId/trace` and return HTTP `200 { trace: null, reason: "no-trace" }` when an existing session/turn has no trace file (keeping `404` only for unknown sessions), eliminating browser console noise in `ChatTraceDrawer`.
- Suppress `empty-args-repeat` lint warnings in `@reactive-agents/trace` when a tool has only 1 `{}` call in 1 iteration and subsequently succeeds (`ok: true`) later in the same run, preserving `warn` for unrecovered single calls or `>= 2` calls in 1 iteration and `error` for `>= 2` distinct iterations.
