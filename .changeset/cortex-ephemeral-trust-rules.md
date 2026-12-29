---
"@reactive-agents/cortex": patch
---

Settings > Trust Rules now marks session-only workspace trust (for example `$HOME`, or any folder trusted with `sessionOnly`) as in-memory only. These grants were already kept out of SQLite; the `trust.list`, `trust.workspaceList`, `trust.workspaceGrant` and `GET /api/trust/grants` responses now add `ephemeral: true` to them, and the panel shows a "Session only" badge and drops a revoked row at once.
