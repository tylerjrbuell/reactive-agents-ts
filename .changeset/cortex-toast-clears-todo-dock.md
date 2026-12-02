---
"@reactive-agents/cortex": patch
---

Cortex toasts on the chat page now also sit above the conversation to-do dock, so they no longer cover its Add button. The dock registers its height with the toast stack, which follows it as the dock opens, grows and unmounts.
