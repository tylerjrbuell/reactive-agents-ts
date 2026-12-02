---
"@reactive-agents/cortex": patch
---

Fork from here keeps working after the first fork. Cortex builds durable runs with `retention.compactCheckpoints: false`, so a finished run keeps a checkpoint for every iteration instead of only its last one. Before, forking a run built the child agent, which compacted the origin's older checkpoints, and a second fork of the same run (or any fork after another run of the same chat) failed with "No checkpoint at or before iteration N". An explicit `durableRuns.retention` in a saved config still wins, and the 50-run / 30-day limits still bound the store. The failure message now numbers iterations the way the run view does (1-based) and says that runs made by an older Cortex keep only their last iteration. The chat turn's usage line now wraps at phone width instead of clipping the turn's right edge.
