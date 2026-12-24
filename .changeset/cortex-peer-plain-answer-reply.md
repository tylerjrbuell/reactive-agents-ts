---
"@reactive-agents/cortex": patch
---

A Bot that answers a peer question in plain text, without calling `peer.reply`, now still reaches the sender. When the recipient's wake turn ends (including a wake that was queued while the recipient was paused or busy), Cortex delivers the turn's final answer through the same claim, durable-wait and sender-wake path `peer.reply` uses. Delivery happens once: a turn that already called `peer.reply`, an already answered message, an empty answer or a failed turn delivers nothing extra.
