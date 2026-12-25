---
"@reactive-agents/cortex": patch
---

Add a regression test for a background shell command that floods output: the retained tail stays under its byte cap with the truncated marker, resource events stay lifecycle-only, the server event loop keeps turning, and Stop answers promptly. The fix itself (backpressure on the shell tool's output capture) ships in `@reactive-agents/tools`.
