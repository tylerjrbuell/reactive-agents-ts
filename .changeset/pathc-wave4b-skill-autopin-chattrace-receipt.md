---
"@reactive-agents/reactive-intelligence": patch
"@reactive-agents/runtime": patch
"@reactive-agents/ui-core": patch
"@reactive-agents/svelte": patch
"@reactive-agents/cortex": patch
---

Path C Wave 4b: stop eager Turn-0 skill-body auto-injection when `activate-skill` is on the active tool surface (`progressiveDisclosure`), compact active skill stubs in `<available_skills>` (`<= 650` chars), unify non-streaming `POST /api/chat/sessions/:id/chat` trace flush and receipt persistence with `POST /chat/stream`, and display honest meta-tool-only receipt copy instead of contradicting the turn header with "The run made no tool calls".
