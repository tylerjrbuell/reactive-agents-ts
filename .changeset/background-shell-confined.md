---
"@reactive-agents/tools": patch
---

`shell-execute` with `background: true` starts a real background process or fails and says why; it no longer runs in the foreground when no background service is present. The process gets the same minimal environment as a foreground command, so provider keys of the host stay out. New optional `inheritEnv` on `StartBackgroundProcessRequest` (default `true`), and `gitConfig` / `gitReadOnly` on `startBackgroundShell`.
