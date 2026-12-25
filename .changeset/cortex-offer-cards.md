---
"@reactive-agents/cortex": minor
"@reactive-agents/cli": minor
---

Add interactive Offer Card support (`--offer` / `offer: true`) across the `CortexOp` registry, `POST /api/ops/:id`, `rax cortex <noun> <verb> --offer`, the in-chat `cortex` tool, Cortex Chat UI inline Offer Cards, and the brace-free `cortex` skill. Offering a creation or configuration op validates input strictly with zero state mutation (allowed even under `read-only` run tokens/postures) and renders a card you can accept or dismiss in Cortex Chat guarded by operator confirmation.
