---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

`run(input, { signal })` is new: aborting the signal interrupts the run the way `terminate()` does, and `run()` rejects. Agents built with `.withDurableRuns()` and `run(input, { plan })` runs do not honor the signal yet. The option type is exported as `RunSignalOption` from `@reactive-agents/runtime` and `reactive-agents`.
