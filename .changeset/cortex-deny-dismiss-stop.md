---
"@reactive-agents/cortex": patch
---

Chat approvals: desk Deny of a paused chat turn answers at once instead of blocking on the resumed run (a busy chat answers 409, not 500). Dismiss now ends the turn and releases every gate the chat still holds. New "Deny and stop" ends the turn with no further model call; the card copy says whether Deny lets the turn go on. The approval toast no longer covers the card in the embedded Autonomic Home Chat.
