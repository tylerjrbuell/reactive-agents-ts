---
"@reactive-agents/runtime": patch
---

`.withMetaTools({ checkpoint: true })` now reaches the kernel, so the `checkpoint` meta tool (findings saved across context compaction) can be enabled from the builder and from agent config. It stays opt-in. Sub-agent "real work" detection now uses the shared core meta-tool set, so a child that only called `todo`, `activate-skill` or `discover-tools` no longer counts as having done real work.
