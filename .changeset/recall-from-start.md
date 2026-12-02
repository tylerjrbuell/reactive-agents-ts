---
"@reactive-agents/reasoning": minor
---

New opt-in harness option `recallFromStart` (`.withHarness({ recallFromStart: true })` or `RA_RECALL_FROM_START=1`; default off until the adaptive default-on gate measures it).

On models whose calibration keeps `recall` on the tool list once a tool has run (`observationHandling: "uses-recall"`, as all shipped local calibrations do), `recall` now joins that list after the first tool call. On those tiers this causes nearly every change to the tool list between two model calls, and each change breaks prompt caching and KV-cache reuse from that point on. With the option on, `recall` is listed from the first model call instead, so the tool list stays the same on every iteration.

A `recall` read made before anything is stored is refused with the same rule that used to hide it ("nothing is saved yet. Save a note with recall(key, content), or call a tool first"). A `recall` write is always allowed. Once a tool has run, the tool list is the same as with the option off. Models without that calibration are unaffected: for them `recall` appears only when a stored result names a key, and listing it earlier would invite calls with invented keys. Each iteration where `recall` is listed early emits one `guard-fired` event (`guard: "recall-from-start"`).
