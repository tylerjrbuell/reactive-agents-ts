---
"@reactive-agents/cortex": patch
---

A chat turn whose reply is a tool call written as text is no longer lost on reload.

When a model wrote a call such as `{"name":"server/tool","arguments":{...}}` as its answer, the page showed the turn but Cortex stored nothing, so a reload (or `GET /api/chat/sessions/:id`) came back empty. The exchange is now stored like any other turn. The model still never sees that reply or the user message it answered when the session rebuilds from storage.
