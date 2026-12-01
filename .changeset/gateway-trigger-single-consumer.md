---
"@reactive-agents/runtime": patch
---

A `.withChannels()` gateway without `routes` (the trigger path) now runs one agent turn per inbound message. Before, the gateway's channel subscriber also handled each message from a native adapter, so every message ran a second chat turn without the trigger's persona and doubled the model calls. Every adapter passed to `.withChannels()` is now consumed only by the channel layer. MCP channel notifications keep the subscriber path.

A trigger's `derive()` can no longer put an invalid persona into a prompt. The merged persona is checked with the same validator `start()` uses, and a bad value drops that turn: the agent factory rejects with `PersonaOptionError`, which the channel layer reports as a swallowed `SessionResolutionError`. The next message still runs.
