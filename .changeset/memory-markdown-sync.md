---
"@reactive-agents/memory": minor
---

Add opt-in Markdown memory sync at run boundaries (#317). It is off by default.

With `MemoryConfig.markdownSync: { enabled: true, dir? }`, `bootstrap()` reads `<dir>/<agentId>/memory-sync.md` and `flush()` rewrites it from SQLite (semantic, active procedural and recent episodic entries). `dir` defaults to the database base directory. SQLite stays the source of truth:

- Only semantic entries are read back. An entry is ingested when it is new, or when its `updatedAt` in the meta comment is newer than the stored one. Change `updatedAt` when you hand-edit an entry.
- `flush()` overwrites the file, so edits made to it while a run is in progress are lost. Removing an entry from the file does not delete it from SQLite.

There is no builder option yet; set it on `MemoryConfig`. New exports include `MarkdownSyncConfig`, `formatSyncMarkdown`, `parseSyncMarkdown`, `syncMarkdownOnBootstrap` and `syncMarkdownOnFlush`.
