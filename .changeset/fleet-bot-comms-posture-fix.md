---
"@reactive-agents/cortex": patch
---

Fleet delegation never grants a child a posture above its parent (require-approval, edits-only, answer-for-me and explicit are preserved or capped). Adds audited `peer.send` / `peer.reply` and `team.delegate` ops backed by a durable wait, live `worker.message` turns, a SQLite-persisted wake queue, the `cortex` tool for orchestrator/peer autonomous runs, and compact peer-message and delegation cards in Bot Home Chat.
