---
"@reactive-agents/cli": patch
"create-reactive-agent": patch
---

First-run fixes for `rax` and `create-reactive-agent`.

- `rax demo --help`, `rax bench --help` and `rax eval --help` (and `-h`) print help and exit 0. Before, `demo --help` ran the demo (a live model call when a provider key was set), `bench --help` started a benchmark run, and `eval --help` printed the usage as an error and exited 1.
- `rax --help` Quick start lists commands that work from an npm install with no API key: `rax demo`, `rax init my-agent`, `rax run "Say hello" --provider test`. `examples` and `bench` are marked "(repo checkout only)". Command descriptions line up in one column.
- `rax create agent --recipe researcher|coder|orchestrator` generates an agent with built-in tools: `.withTools({ builtins: "research" })` for researcher and orchestrator (web-search, http-get, grep) and `.withTools({ builtins: "read" })` for coder (file-read, list-directory, grep). The bare `.withTools()` it emitted before registered no capability tools.
- `rax init` rejects a project name that starts with `-` and shows the usage. `rax init --template minimal my-agent` used to create a directory named `--template`.
- The scaffolder's "Target directory is not empty" error adds a next step: "Choose another name, or empty the directory."
- `create-reactive-agent --help` lines up the template descriptions.
