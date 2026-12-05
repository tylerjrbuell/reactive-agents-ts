---
"@reactive-agents/cortex": patch
---

Chat sessions keep the tools earlier turns discovered or used across a rebuild. Cortex stores `session.carriedTools()` after each chat turn (new `cortex_chat_sessions.carried_tools_json` column) and passes it back as `initialCarriedTools` when the session is rebuilt after a server restart or eviction, so the first iteration of the next turn still offers those tools instead of hiding them and making the model run `discover-tools` again. A fork copies the list; Clear drops it.
