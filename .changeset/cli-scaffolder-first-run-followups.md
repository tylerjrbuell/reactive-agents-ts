---
"@reactive-agents/cli": patch
"create-reactive-agent": patch
---

First-run fixes for `rax init`, `rax eval`, `rax serve --help` and `create-reactive-agent`.

- `rax init` accepts `--template=<name>` as well as `--template <name>`, before or after the project name. `rax init my-agent --template=with-tools` used to ignore the flag and scaffold `minimal`.
- `rax init` has a `--provider` flag (`anthropic`, `openai`, `google`, `groq`, `xai`, `ollama`; `gemini` is accepted as `google`). Without it the provider is still detected from your API key env vars.
- `rax init` errors, with the usage line, on an unknown option, a flag without a value, a second positional argument, and an unknown template or provider (the error lists the valid values).
- `rax init` and `create-reactive-agent` reject a project name npm would refuse (uppercase, spaces, path separators, `.`) before writing anything. The error states the rule and gives an example.
- `rax eval run --provider` is validated. An unknown name is an error that lists the valid providers. Every provider the CLI accepts now runs on that provider: names other than `anthropic`, `openai` and `test` used to run on the test provider.
- `rax serve --help` fits an 80-column terminal; no line wraps.
- The `rax` banner carries the tagline "Agents you can control, audit and improve."
- `create-reactive-agent` exports `listProviders`, `isProvider` and `validateProjectName`.
