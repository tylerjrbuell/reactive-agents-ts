---
"@reactive-agents/cortex": patch
"@reactive-agents/ui-core": patch
---

The run Inspector has a Tool surface tab. It shows the tools the model could call on the run's latest iteration (one model call), and every tool the kernel left out with the reason in plain words, so "why can't the agent see tool X" has an answer on screen. The tab searches by tool name or reason, and shows an unknown reason as the kernel recorded it. It reads the `ToolSurfaceResolvedEmitted` event a run already records; no new event.

ui-core adds `foldToolSurface` (with the `ToolSurfaceView`, `ToolSurfaceRow`, `ToolSurfaceStatus` and `ToolSurfaceEventLike` types) so any run or chat UI can build the same surface. The plain-word reasons and the search stay in Cortex.

The chat quick bar's shell chip no longer lists the toolset's programs (`Shell: git · ls · cat only`) while tools are switched off. Tools off builds no `shell-execute`, so the chip reads `Shell off`. A large shell toolset such as `coding` shows as `Shell: git · ls · cat +34 more` instead of every program; the tooltip keeps the full list.
