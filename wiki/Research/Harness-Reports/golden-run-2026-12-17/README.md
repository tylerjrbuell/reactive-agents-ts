---
type: research
status: current
created: 2026-12-17
tags: [golden-run, docs, receipt, rax-diagnose]
---

# Golden run recapture, 2026-12-17 (success + staged failure)

Live captures on VERSION `0.22.0`, model `gemma4:e4b` via Ollama, same task as [[golden-run-2026-11-19b/README|2026-11-19b]]. Script: `packages/benchmarks/scripts/capture-golden-run.ts`; builder chain: `golden-run-builder.ts`. Tracker: #376.

## Success

`run.json`, `success-trace.jsonl`, `success-cause.txt` (`cause=none status=success`). `web-search` ran with a Keenable key supplied to the capture command's environment only. Receipt `tool-grounded`, 3 tool calls.

## Failed variant: a staged failure, labelled as such

Owner decision (#376): the failed run is built with a tool that always errors, and the docs page says so. No run is hand-edited; the capture records `capture.failureKind = "always-erroring-tool"`, the tool name and its error text.

Setup (`GOLDEN_MODE=failed`): the agent's only tool is a custom `moon-data-api` whose handler always fails with `moon-data-api is unavailable: upstream service returned HTTP 503.`. It has no `file-write` and no `web-search`, so it has no other way to get the data or write the report. Files: `failed-run.json`, `failed-trace.jsonl`, `failed-cause.txt` (`cause=tool-failure/all-calls-failed`, decisive), `failed-attribute.txt` (`environment:tool-failure`).

Runs on this setup, all kept in `/tmp` and not committed except the chosen one:

| Setup | Result |
| --- | --- |
| failing tool + `file-write` (2 runs) | both `success: true`: the model wrote placeholder reports saying the data was unavailable. Not a failed run, so this setup was dropped |
| failing tool only, run 1 | `failed`, 2,722 ms |
| failing tool only, run 2 | `abstained`, 5,243 ms |
| failing tool only, run 3 (**chosen**, median wall time) | `abstained`, 5,153 ms, `01MA2NYH86TFHSWAHY6C7AJJX0` |

3 of 3 runs on the final setup were unsuccessful (`failed` once, `abstained` twice), always with the tool errors as the decisive cause.

Side finding for the owner: with `file-write` present, the receipt on the placeholder-report runs was still `tool-grounded` although every data call failed. Not changed here (out of scope: docs-only PR).

`capture.builderLines` in `failed-run.json` still shows the success chain (`web-search`, `file-write`); the failed page does not display it and states the real tool setup in its own text.

Capture note: `GOLDEN_OUT` must be an absolute path; the script changes directory before writing.
