---
"@reactive-agents/runtime": patch
---

Traces no longer record path or free-text `RA_*` environment values. The `run-started` event's `config.env` now records a value only when it is a boolean or a number (`1`, `true`, `off`, `4000`); any other value (a home directory, a calibration dir, free text) records `<set>`, and a secret-looking name (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `AUTH`, `CREDENTIAL`) records `<redacted>` instead of being left out. Before this, a trace could carry local paths such as `RA_TEST_REAL_HOME`, which matters because traces are shared and sometimes committed. The rule matches the benchmarks provenance record.
