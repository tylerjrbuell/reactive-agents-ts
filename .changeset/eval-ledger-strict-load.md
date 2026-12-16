---
"@reactive-agents/eval": patch
"@reactive-agents/cli": patch
---

Fix a data-loss hazard in the improvement ledger (GH #359). `loadGateLedger` used to return an empty ledger when the file failed to decode, so a caller that saved the result replaced the recorded history with one entry.

- `loadGateLedger` now returns `Effect<EvalGateLedger, GateLedgerLoadError>`. Only a missing file gives an empty ledger. A read error, invalid JSON or a shape the schema rejects fails with `GateLedgerLoadError` (`path`, `message`, `cause`). On success it returns the parsed file as stored, so a load then save leaves the file byte-equal.
- The ledger schema now accepts what the committed ledger holds: status `inconclusive`, `tokenOverheadPct: null`, and the optional `correction` and `attribution` records.
- `recordGateOutcome` books an `underpowered` verdict as `inconclusive` (it was `rejected`) and never pins a regression baseline for it.
- `rax eval gate --ledger` and `rax eval ledger` exit 1 and leave the file untouched when the ledger exists but is unreadable, invalid JSON or the wrong shape, instead of overwriting it. Only a missing file starts a new ledger.
