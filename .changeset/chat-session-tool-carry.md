---
"@reactive-agents/runtime": patch
---

A chat session now carries the tools a turn used, not only the ones it found with `discover-tools`, so the next turn sees them at its first iteration. A host that rebuilds sessions can keep that carry: read `session.carriedTools()` after a turn, store it, and pass it back as `agent.session({ initialCarriedTools })`. Carried names only change which tools are shown; a name the run may not use (unregistered, outside `allowedTools`, forbidden) is dropped before the first model call. The run-end `onDiscoveredTools` report now lists the discovered tools followed by the non-meta tools the run used; a failed run reports its discovered tools only.
