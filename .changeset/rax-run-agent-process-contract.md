---
"@reactive-agents/cli": minor
---

`rax run --agent <file>` and `rax serve --agent <file>` run an agent file (an Open Agent Spec document or a plain `AgentConfig` JSON); `--provider`, `--model`, `--name` and the other flags override the file. A file that declares code tools rax cannot provide, a `Flow` root, or an unreadable file exits 2 with the reason. Secrets that did not resolve and fields with no effect print as warnings on stderr.

`rax run` now behaves like a Unix process: the answer goes to stdout and status and metrics to stderr; the task is read from stdin when none is given and stdin is piped; `--events jsonl` streams every run event as a JSON line; `--durable` records the run so `rax ps` and `rax attach` see it; `--test-scenario <file>` scripts the keyless test provider. Signals control the run: SIGTERM stops gracefully, a second SIGTERM or SIGINT terminates, SIGTSTP/SIGCONT pause and resume, SIGUSR2 prints a JSON snapshot on stderr. Exit codes follow the run's typed outcome: 0 completed, 1 failed, 2 usage or config error (was 1), 3 abstained, 130/143 terminated by SIGINT/SIGTERM. Unknown `rax run` flags are now a usage error instead of being ignored.
