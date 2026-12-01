---
"@reactive-agents/channels": minor
---

Route acknowledgements default to a new `ack.source: "narration"`. The router shows the typing indicator at once and forwards the agent's first pre-tool narration (the sentence it writes before its first tool call) the moment it arrives. If nothing has gone out after `afterMs` (default 20 s for this source), it sends one canned line (default `"Still working on it…"`). It makes no extra model call. A fast answer with no narration sends nothing extra, and the final reply no longer repeats narration the sender already got.

Behavior change: a route with `ack: {}` used to send `"On it..."` after 4 s. To keep that, set `ack: { source: "canned" }`. `source: "model"` still calls the session's `acknowledge` port as an explicit opt-in.
