---
"@reactive-agents/tools": patch
---

Stop and terminate now stop the work a tool call started, not only the tool fiber. When a `shell-execute` or host-mode `code-execute` call is interrupted, its whole process group (children included) gets SIGKILL at once instead of living until the timeout (measured 2-5ms after the interrupt). An interrupted MCP tool call aborts its request, so the SDK sends `notifications/cancelled` and the server learns the call was cancelled.
