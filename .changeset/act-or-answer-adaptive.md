---
"@reactive-agents/reasoning": minor
---

Act-or-answer has a new `"adaptive"` mode: `.withHarness({ actOrAnswer: "adaptive" })` or `RA_ACT_OR_ANSWER=adaptive`. The default does not change (off).

Adaptive mode is the forced retry. It acts only after an observed stall: a reply with no tool call while tool work is still outstanding. It does not act in two cases where forcing a call measured harm:

- The stalled reply already is the content of a file the run owes. That means a long reply, an owed write, no listed input unread, and a successful tool result already in the run. Forcing would commit that draft before the next iteration's write steer could improve it.
- The reply declines because an input is missing, and a tool result in this run already said "not found".

Adaptive mode never forces a first request and never reads the per-model calibration. Each stand-down emits a `guard-fired` event with guard `act-or-answer-stand-down` (`reason` names the case). Forced retries keep the `act-or-answer` guard name and carry `mode: "adaptive"`.

`disabledGuards` also accepts the think-time ids `act-or-answer` and `final_turn_thinking` (exported as `THINK_GUARD_IDS`). A disabled one acts as off whatever its mode, so a forked run can switch either one off by itself.
