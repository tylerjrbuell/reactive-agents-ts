---
"@reactive-agents/cli": minor
---

`rax reflex` is now the command for stimulus/trigger rules. `rax autonomic` still works as an alias: it prints a one-line deprecation notice to stderr (stdout and `--json` stay clean) and runs `rax reflex`. `rax reflex list` and `rax bot list` now use Cortex `/api/ops` (`reflex.list`, `autonomic.list`) when Cortex answers a ~300 ms probe and a token is set. Otherwise, or with `--local` (no network at all), they use the existing local file/RunStore path.
