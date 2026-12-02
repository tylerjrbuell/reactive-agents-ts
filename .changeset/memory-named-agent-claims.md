---
"@reactive-agents/memory": patch
---

Memory's filter for claims about the agent's own tools and access now accepts the agent's own names. Pass `selfNames` (for example the agent name and the persona name) to `createMemoryLayer`. A third-person claim such as "Jarvis has no file access" is then dropped at extraction and at recall (bootstrap, semantic search and the memory.md projection), the same as "I have no file access". Claims about other people ("Alice has no file access") are kept. Names shorter than 3 characters are ignored. Without `selfNames` the filter behaves as before. `MemoryExtractorTier2Live` takes `selfNames` as an optional second argument.
