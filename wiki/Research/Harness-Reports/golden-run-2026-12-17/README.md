---
type: research
status: current
created: 2026-12-17
tags: [golden-run, docs, receipt, rax-diagnose]
---

# Golden run recapture, 2026-12-17 (success only)

Live success capture on VERSION `0.22.0`, model `gemma4:e4b` via Ollama, same task and builder chain as [[golden-run-2026-11-19b/README|2026-11-19b]] (`goldenBuilderLines()`). `web-search` ran with a Keenable key supplied to the capture command's environment only. Files: `run.json`, `success-trace.jsonl`, `success-cause.txt` (`cause=none status=success`). Tracker: #376.

## Failed variant: not recorded

No honest, reproducible failed run came out, so `apps/docs/src/data/golden-run-failed.json` stays the v0.18.0 capture and this folder has no `failed-run.json`.

| Attempt | Setup | Result |
| --- | --- | --- |
| earlier (12-17) | cap 2, four runs | all succeeded |
| earlier (12-17) | cap 1 | empty 382 ms run, no tool calls |
| 1 | keyless, cap 3 | success (tool errors, then a hedged answer) |
| 2 | keyless, cap 4 | `failed`, `cause=tool-failure/all-calls-failed` (3 of 3 calls errored), stopped by the dispatcher early-stop guard, not the cap |
| 3 | keyless, cap 4 | success |
| 4 | keyless, cap 10 | success |

Attempt 2 is a real failure, but the model recovered in 3 of 4 keyless runs, so it is not reproducible. It also did not hit the cap, while the page copy and `generate-golden-run.ts` assume "iteration cap forced low" (`capture.maxIterations`, "cannot know the cap was set low on purpose"). Recording it would need a copy and generator change plus a reproducible trigger (for example a task tool that always errors). That design is the owner's call.

Capture note: `GOLDEN_OUT` must be an absolute path; the script changes directory before writing.
