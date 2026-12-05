---
"@reactive-agents/cli": patch
---

First-run fixes for `rax`.

- `rax demo` with no key and no Ollama now says it is showing a recorded example and prints no duration, step or token figures (it used to print made-up numbers as if measured). With Ollama running it picks `qwen3:4b` (the scaffolder's default) when pulled, else the smallest pulled chat model, instead of the first listed one. Inside a project that already depends on `reactive-agents`, the footer skips the install line.
- `rax run` prints the run's id and the next step, `rax-diagnose cause <runId>`, on stderr after the run (not with `--quiet` or `--events`), so you diagnose your own run rather than whichever trace is newest. A failed run off a terminal prints its error once instead of twice; `--verbose` still shows the live log lines.
- A missing API key now also names the keyless options: `--provider test` (canned text, no model call) and `--provider ollama` (local model). This applies to `rax run`, `rax serve` and `rax playground`.
- `rax --help` shows the Quick start first, prints the banner only on a terminal, and no longer lists `bench` and `examples`, which only work in a repo checkout (they still run).
- `rax init` uses the scaffolder's own provider detection (`detectProviderFromEnv` from `create-reactive-agent`), so `rax init` and `npm create reactive-agent` cannot pick different defaults.
