---
"@reactive-agents/cli": minor
---

`rax serve --protocol mcp` accepts `--response-format <text|json>` (json puts the full JSON result in the tool's text block, so an external agent can pipe it to `jq`) and `--run-timeout-ms <ms>` (wall-clock budget per run, default 5 minutes). Both work over stdio and HTTP. A bad value, or either flag with `--protocol a2a`, exits 2 with a one-line usage error.
