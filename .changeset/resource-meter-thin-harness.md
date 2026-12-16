---
"@reactive-agents/core": minor
"@reactive-agents/reasoning": minor
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Add an opt-in resource meter and a thin harness preset (experimental, off by default).

- `.withHarness({ resourceMeter: true })` (or `RA_RESOURCE_METER=1`) appends one harness-written line of at most 25 tokens to the end of the message tail each iteration: context used, iterations left, tokens left (with a token budget), time left (with `.withTimeout()`), and whether the last model call hit the prompt cache. It never enters the system prompt, so the cached prefix is unchanged. With the meter off, requests are byte-identical to before.
- New harness hook tag `prompt.meter` (`ResourceMeterReading`, `MeterCtx`): return a string to replace the line, `null` to drop it, `undefined` to keep it. The result is capped at 25 tokens.
- `thinHarness()` returns a `HarnessConfig` that turns off the harness's default-on scaffolding switches (answer turn, parallel-call hint, input prefetch, todo auto-tick and refund, plan tool catalog, final-turn thinking), for frontier-class models. Spread it into `.withHarness()`; it does not turn the meter on.

The docs-visible setting is `.withHarness({ resourceMeter: true })`.

The resource meter did NOT pass the project's Lift Rule. The gate verdict was underpowered, booked as inconclusive and left unpinned in the improvement ledger (entry 93, GH #329). It stays opt-in and experimental, is not a recommended default, and ships so others can reproduce the ablation. `thinHarness()` is a preset for frontier-class models and does not turn the meter on. Any default change needs a new cross-tier ablation.
