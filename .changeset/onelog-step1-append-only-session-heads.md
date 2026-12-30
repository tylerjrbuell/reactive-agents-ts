---
"@reactive-agents/core": minor
"@reactive-agents/runtime": minor
---

One Log (G8) Step 1: `session_entries` is now append-only at the database level.

Core adds `read_marker` and `branch_head` session entry kinds and optional lossless turn metadata (`provider`, `model`, `costUsd`, `costKnown`, `context`, `traceMeta`); `extractSessionEntryChain` honors `branch_head` rewinds. Runtime switches `session_entries` to plain `INSERT`, adds `BEFORE UPDATE` / `BEFORE DELETE` triggers that abort, and maintains a derived, rebuildable `session_heads` table (`rebuildSessionHeads(db)`). `deleteSessionEntries` is now a logical reset that appends a `branch_head`; `listSessionEntries` returns the raw log and `getSessionChain` the active lineage. Appending a duplicate `entryId` is now a no-op.
