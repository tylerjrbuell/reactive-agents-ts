---
"@reactive-agents/cortex": patch
---

Destructive actions in Cortex now ask before they run.

Delete chat (the chat list menu), delete eval case, delete saved prompt, remove a saved voice key, remove a goal schedule and Settings "Reset to defaults" ran at once with no way back. They now use the shared confirm dialog, like deleting a bot, budget or eval set already did. A guard test lists every module that sends an HTTP DELETE, so a new one has to decide how it confirms.
