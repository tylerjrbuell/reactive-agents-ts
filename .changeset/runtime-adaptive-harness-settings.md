---
"@reactive-agents/runtime": patch
---

The runtime now carries the new reasoning harness settings end to end:

- JSON agent configs (`toConfig()` / `fromConfig()`) keep `actOrAnswer: "adaptive"`, `finalTurnThinking` (`"adaptive"` or `"off"`), `inputPrefetch` and `recallFromStart`. Before this, the config schema did not know these settings.
- The `run-started` event's `config.mechanisms` records `finalTurnThinking` (default `"off"`), `inputPrefetch` and `recallFromStart` (default `false`). An `actOrAnswer: "adaptive"` setting is recorded as `actOrAnswer: "adaptive"`.
- The `disabledGuards` docs on `.withHarness()` and the config schema now list every id it accepts: the act-time tool-call guards, `loop_guidance`, `grounding_redirect`, `act-or-answer` and `final_turn_thinking`. Switching them off is for measurement only.

All four settings stay off by default.
