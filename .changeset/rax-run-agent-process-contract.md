---
"@reactive-agents/cli": minor
---

`rax run --agent <file>` and `rax serve --agent <file>` run an agent file (an Open Agent Spec document or a plain `AgentConfig` JSON); `--provider`, `--model`, `--name` and the other flags override the file. A file that declares code tools rax cannot provide, a `Flow` root, or an unreadable file exits 2 with the reason. Secrets that did not resolve and fields with no effect print as warnings on stderr.

`rax` treats an agent file as untrusted input:

- **Your API key goes only where you send it.** When a stored or env key would be sent to the file's `llm_config.url`, `rax` does not use that URL as the Ollama or LiteLLM endpoint: it exits 2 and names the endpoint. Pass `--allow-file-endpoint` to accept it; `rax` then prints the endpoint on stderr. When no key would be sent, the file's endpoint is applied with a notice naming it.
- **Running a file's commands needs your trust.** Some files start local commands (stdio MCP servers), give the model a shell (`tools.terminal`), call remote agent tools (`agentTools[].remoteUrl`), or read values from your environment. Before building such a file, `rax` lists each command with its arguments, each remote agent URL, and the env names it reads. On a terminal, it asks you to confirm. Without a terminal it exits 2 unless you pass `--trust-file`. With `--trust-file`, `rax` still prints what it allows before anything connects. A `$env` name that a field may not read is reported as refused, not as unset.
- **Telemetry stays local.** A file's telemetry upload (`reactiveIntelligence.telemetry`) and Cortex URL (`observability.cortex`) are left out, with one stderr line per dropped setting and how to keep it. `--trust-file` keeps them and lists them with the other trusted items.

`rax run` now behaves like a Unix process: the answer goes to stdout and status and metrics to stderr; the task is read from stdin when none is given and stdin is piped; `--events jsonl` streams every run event as a JSON line; `--durable` records the run so `rax ps` and `rax attach` see it; `--test-scenario <file>` scripts the keyless test provider. Signals control the run: SIGTERM stops gracefully, a second SIGTERM or SIGINT terminates, SIGTSTP/SIGCONT pause and resume, SIGUSR2 prints a JSON snapshot on stderr. Exit codes follow the run's typed outcome: 0 completed, 1 failed, 2 usage or config error, 3 abstained, 4 paused awaiting approval or input, 130/143 terminated by SIGINT/SIGTERM (see the exit-code change note for what moved).
