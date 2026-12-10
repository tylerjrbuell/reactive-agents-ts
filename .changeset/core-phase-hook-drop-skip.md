---
"@reactive-agents/core": patch
---

Removed the never-implemented `{ skip: true }` return member from `PhaseHookFn`. The harness only ever acted on `{ abort }`, so a hook returning `skip` had no effect. A lifecycle-phase hook now returns `void` or `{ abort }`; the type says so.
