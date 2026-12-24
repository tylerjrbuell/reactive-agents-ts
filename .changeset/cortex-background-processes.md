---
"@reactive-agents/cortex": patch
"@reactive-agents/runtime": patch
---

Background shell commands work in Cortex chats, desk runs and gateway agents: `shell-execute` with `background: true` returns at once, the process shows in the Background processes popover, and an agent lists, reads and stops only its own processes with `manage-processes`. Stopping the server ends them. The read-only shell refuses background commands, also when the runtime provides a background process service.
