---
"@reactive-agents/tools": minor
---

`setScratchpadBounded` now returns `{ spilled }`: the key and character count of any entry it wrote to disk instead of memory. The list is empty when the value stayed in memory, including when the disk write failed and fell back. Spill behavior is unchanged, and callers that ignore the return value keep compiling. New exported types: `ScratchpadWriteResult`, `SpilledScratchpadEntry`.
