---
"@reactive-agents/judgment": patch
---

Interrupting a System-1 judge call (approval-judge deadline, run stop) now aborts the in-flight HTTP request immediately instead of leaving it open until the backend timeout. Applies to the shared System-1 engine (Ollama) and the Jev backend.
