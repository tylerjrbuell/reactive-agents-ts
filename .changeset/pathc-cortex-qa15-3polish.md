---
"@reactive-agents/cortex": patch
---

Polish Cortex chat UX and session creation API validation:

- Auto-close the chat header **Token breakdown** popover immediately when clicking **Context tab**, pressing `Escape`, or clicking outside, suppressing hover/focus re-open until the pointer leaves so it never intercepts Inspector drawer tabs at `1280×720`.
- Surface a compact `Turn 0 prompt: <N> tok` badge on the Inspector Context tab when trace iteration-0 `inputTokens` or `turn.context.tokensUsed` is present.
- Return an actionable validation hint when unsupported field `"title"` is passed to `POST /api/chat/sessions`, explaining that session titles are auto-derived from the first message or updated via `PATCH /api/chat/sessions/:id`.
