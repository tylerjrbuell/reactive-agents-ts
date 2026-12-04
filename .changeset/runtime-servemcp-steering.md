---
"@reactive-agents/runtime": minor
---

`agent.serveMCP({ steering: true })` lists a `steer_run` tool beside `run_agent`, so an external agent on another harness can send a steering message (user input a live run applies at its next iteration boundary) to a run by id. It is off by default and the runtime does no authentication of its own: enable it only behind `token`, `oauth` or a trusted stdio host. The served executor also accepts a caller-chosen run id in its context and passes it to `run()` as the task id; a malformed id, or one already in use by a live run, is refused and never overwrites another run. A served `run_agent` call runs through plain `run()`, which is not steerable yet, so `steer_run` answers `no-live-run` for it until the run path is steerable.
