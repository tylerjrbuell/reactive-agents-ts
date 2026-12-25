---
"@reactive-agents/tools": patch
---

A background shell command that floods output (for example `seq 1 900000000`) no longer starves the host's event loop. The output reader pauses briefly after a short burst of handler time, and a multi-megabyte chunk is decoded only for the part the bounded tail can keep. Stop and the completion event stay prompt; retained output is still capped and marked truncated.
