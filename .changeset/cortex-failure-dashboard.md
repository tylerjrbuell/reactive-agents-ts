---
"@reactive-agents/cortex": minor
---

Cortex has a cross-run failure dashboard at `/runs/failures` (the Failures button on the Runs page), served by `GET /api/runs/failures?window=7d|30d|all&limit=` with `model`, `provider`, `strategy`, `tool`, `cause` and `verdict` filters. It folds the framework's own per-run diagnosis (the engine behind `rax-diagnose attribute --all`) over the recent run traces: top causes, a harness / model / environment split, breakdowns by model, provider and strategy, a per-tool failure table (a tool that keeps rejecting its arguments shows even when its runs ended well), a per-day trend, and the runs behind every number, each linking to its "Why it ended" card. Chat turns and desk runs are both included. Reads are bounded (newest 300 traces, a time limit, one diagnosis cache shared with the run view) and the page says how much it read.
