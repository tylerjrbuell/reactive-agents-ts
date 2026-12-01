---
"@reactive-agents/cortex": patch
---

Pause, Stop and Terminate show their effect at once. The buttons read "Pausing…", "Stopping…" or "Terminating…" the moment you click, repeat clicks are ignored, Terminate stays available to end a run now, and a plain note explains a wait on the current model call. The server answers each request immediately instead of holding it for the grace period (up to 10 seconds for a durable desk run, 13 for a chat turn), and the final state arrives by push. A second Stop while one is pending, or a Stop of a run waiting on a question, ends the run right away. A request the server does not accept rolls the button back with an error.
