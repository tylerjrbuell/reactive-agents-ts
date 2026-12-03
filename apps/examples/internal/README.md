# internal/

Maintainer files. These are **not user examples**: do not copy code from here into an application.
User examples live in [`../src/`](../src/).

This folder is outside `src/` on purpose. The docs MCP server (`@reactive-agents/docs-mcp`) and the
example READMEs index `src/` only, so nothing here is offered to a coding agent or a new reader as
working code.

## expected-failure/

Each file describes a feature the framework does not have yet, written as a check that fails today
and passes once the feature ships. The example runner (`../index.ts`) registers each one with
`expectsFail: true`: a failure counts as the expected result, and a pass is reported as an error so
the flag gets removed in the same change that ships the feature.

| Runner id | File | Feature it waits for |
| --- | --- | --- |
| FX1 | `expected-failure/with-session-persistence.ts` | A `.withSessionPersistence()` builder method |
| MX1 | `expected-failure/a2a-cassette-replay.ts` | Offline record and replay of agent-to-agent (A2A) messages |
| AX1 | `expected-failure/with-trace-recorder.ts` | A `.withTraceRecorder({ path })` builder method |
| R23 | `expected-failure/24-mechanisms-cassette-xfail.ts` | Recorded-run fixtures for four harness mechanisms the test provider cannot trigger |
| IX1 | `expected-failure/hitl-approval-gate.ts` | A handler that connects the `human-escalate` decision to the approval gate |
| IX2 | `expected-failure/controller-variants-unwired.ts` | Handlers for three controller decisions that have an evaluator and no handler |

They run with the suite, on the test provider, with no API key:

```bash
bun run apps/examples/index.ts --offline            # counts them as expected failures
bun run apps/examples/index.ts --offline --strict   # counts them as failures
```

## probes/

Scripts a maintainer runs by hand to check framework internals. None is registered in the runner.
Most call a live local model through Ollama, so their output is not deterministic.

| File | What it checks | Needs |
| --- | --- | --- |
| `probes/critique-probe.ts` | The shared critique pass in the reflexion and plan-execute-reflect strategies | Ollama |
| `probes/finalize-probe.ts` | The shared finalize step produces the same output for both strategies | Ollama |
| `probes/finalize-probe-tools.ts` | The same finalize check with real tool calls | Ollama, network |
| `probes/run-pass-probe.ts` | The shared pass runner on a multi-pass and a single-pass strategy | Ollama, network |
| `probes/with-lean-harness.ts` | `.withLeanHarness()` uses no more steps or tokens than the full harness | Nothing on the test provider, but the comparison only means something on a live model |
| `probes/perf-bottleneck-isolation.ts` | Where run time goes: framework overhead, memory, tools, model | Ollama |

Run one from the repo root, for example:

```bash
bun run apps/examples/internal/probes/critique-probe.ts
```
