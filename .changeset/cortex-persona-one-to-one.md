---
"@reactive-agents/cortex": patch
---

The Lab persona now maps one to one with the framework persona: name, role, background, instructions, tone, traits (a list) and response style, in the builder, the chat, desk runs and gateway agents, and in every export. Exports show `.withPersona({ role, traits: ["a", "b"], responseStyle })` instead of joining the traits and response style into `instructions`. Saved agents and agent files that stored them joined still load, split back into the matching fields.
