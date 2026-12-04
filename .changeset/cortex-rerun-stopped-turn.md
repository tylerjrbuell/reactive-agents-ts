---
"@reactive-agents/cortex": patch
---

Editing or re-running a chat message after you stopped the run no longer fails with "Turn <id> not found in session". The server stores a stopped or broken turn as an incomplete exchange, but the chat UI kept its optimistic client ids for it and never re-read the stored row ids. It now re-syncs after every turn that reached the stream.
