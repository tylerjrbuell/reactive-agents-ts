---
title: Glossary
type: reference
description: >-
  Every Reactive Agents term in one line, with a link to its full definition:
  run, pass, iteration, harness, kernel, strategy, guard, gate, Reactive
  Intelligence and more.
topic: concepts
related:
  - concepts/how-it-fits
  - reference/cheatsheet
---

One line per term. The full definitions and the picture that ties them together are in [How Reactive Agents fits together](/concepts/how-it-fits/).

## Product and building

- **[Reactive Agents](/concepts/how-it-fits/#reactive-agents)**: the open-source TypeScript framework for building agents; its core is the harness.
- **[Builder](/concepts/how-it-fits/#builder)**: the typed, chainable API (`ReactiveAgents.create().with*()`) that produces an agent.
- **[Agent](/concepts/how-it-fits/#agent)**: a built, runnable instance that runs tasks and chats.
- **[Runtime](/concepts/how-it-fits/#runtime)**: the layer that executes agents and takes each run through its lifecycle; it hosts the harness.

## Units of work

- **[Task](/concepts/how-it-fits/#task)**: what the agent is asked to do.
- **[Run](/concepts/how-it-fits/#run)**: one execution of a task, with exactly one outcome (success, partial, failed, aborted).
- **[Session and turn](/concepts/how-it-fits/#session-and-turn)**: a chat session is a sequence of turns; a turn is one user message and the agent's reply.
- **[Pass](/concepts/how-it-fits/#pass)**: one execution of the kernel loop inside a run; plan-execute runs one pass per plan step.
- **[Iteration](/concepts/how-it-fits/#iteration)**: one model turn inside a pass; `maxIterations` counts iterations across all passes.
- **[Step](/concepts/how-it-fits/#step)**: the recorded observation of one iteration (`ReasoningStep`); not a plan step.

## Runtime lifecycle

- **[Lifecycle phase](/concepts/how-it-fits/#lifecycle-phase)**: one of the 12 ordered phases of the run lifecycle; lifecycle hooks attach here.

## Harness

- **[Catalyst Harness](/concepts/how-it-fits/#harness)**: the ratified name for Reactive Agents' transparent, controllable, adaptive harness (npm packages remain `reactive-agents` / `@reactive-agents/*`).
- **[Harness](/concepts/how-it-fits/#harness)**: everything that governs the model's work inside a run: strategy, kernel, context, tools, guards and gates, Reactive Intelligence, verification.
- **[Harness hooks](/concepts/how-it-fits/#harness-hooks)**: named points (tags) where you observe and adjust harness behavior.

## Kernel

- **[Kernel](/concepts/how-it-fits/#kernel)**: the one reasoning loop every looping strategy runs on.
- **[Kernel step](/concepts/how-it-fits/#kernel-step)**: the contract for one iteration, state in and state out (`ThoughtKernel`).
- **[Kernel step function](/concepts/how-it-fits/#kernel-step-function)**: one pluggable piece of a kernel step.
- **[Kernel capability](/concepts/how-it-fits/#kernel-capability)**: one of the nine things an iteration is built from (sense, comprehend, attend, reason, decide, act, verify, reflect, learn).

## Strategy

- **[Strategy](/concepts/how-it-fits/#strategy)**: the policy over the kernel: how many passes and in what shape.

## Context and tools

- **[Context profile](/concepts/how-it-fits/#context-profile)**: per-model-tier defaults for context and tools (`local`, `mid`, `large`, `frontier`).
- **[Context assembly](/concepts/how-it-fits/#context-assembly)**: building the prompt for one iteration from the run's state.
- **[Compaction](/concepts/how-it-fits/#compaction)**: shrinking older history into digests when the window fills.
- **[Tool surface](/concepts/how-it-fits/#tool-surface)**: the tools offered to the model on one iteration.
- **[Tool disclosure](/concepts/how-it-fits/#tool-disclosure)**: how permitted tools are presented (`auto`, `all`, `discover`); never changes what may run.
- **[Tool schema allocator](/concepts/how-it-fits/#tool-schema-allocator)**: sizes the tool surface to `schemaBudget`.
- **[Built-in tools and meta tools](/concepts/how-it-fits/#built-in-tools-and-meta-tools)**: built-in tools do work; meta tools steer the run.

## Guards and gates

- **[Guard](/concepts/how-it-fits/#guard)**: a kernel check that can block or redirect an action on one iteration.
- **[Gate](/concepts/how-it-fits/#gate)**: a decision point that holds a run until a condition holds.
- **[Approval gate](/concepts/how-it-fits/#approval-gate)**: waits for a person to approve a risky action.
- **[Exit gate](/concepts/how-it-fits/#exit-gate)**: the single place that decides a pass is done and with what outcome.
- **[Guardrails](/concepts/how-it-fits/#guardrails)**: safety checks on inputs and outputs (injection, PII, toxicity); not kernel guards.
- **[Run envelope](/concepts/how-it-fits/#run-envelope)**: the resolved, read-only settings a run carries.
- **[Run posture](/concepts/how-it-fits/#run-posture)**: the run's stance toward finishing.

## Reactive Intelligence

- **[Reactive Intelligence](/concepts/how-it-fits/#reactive-intelligence)**: the harness layer that watches run signals and intervenes through the RI controller; on by default, experimental.

## Quality

- **[Verification](/concepts/how-it-fits/#verification)**: checks the final output before the exit gate accepts it.
- **[Judgment](/concepts/how-it-fits/#judgment)**: pluggable judges (rule, LLM, local model) that verification and evals call.
- **[Grounding](/concepts/how-it-fits/#grounding)**: whether a claimed result or action is backed by tool evidence from this run.

## Observability

- **[Events](/concepts/how-it-fits/#events)**: the typed stream every layer publishes.
- **[Trace](/concepts/how-it-fits/#trace)**: the recorded, replayable event log of one run.
- **[Receipt](/concepts/how-it-fits/#receipt)**: a summary of what a run did and why it ended, optionally signed.
- **[rax diagnose](/concepts/how-it-fits/#rax-diagnose)**: the command that explains and lints recorded runs (`cause`, `attribute`, `lint`).

## Apps

- **[Autonomic](/features/cortex/autonomics-and-reflexes/)** (alias: Bot): a persistent agent with its own identity, `SOUL.md`, Home Chat, memory, tool posture, budget and workers. Control-plane ops `autonomic.*`; CLI [`rax bot`](/reference/cli/#rax-bot) and `rax cortex autonomic`.
- **[Reflex](/features/cortex/autonomics-and-reflexes/)** (aliases: Trigger, Automation): a stimulus-driven job bound to an Autonomic: Source, zero-token Gate, Action, Delivery. A stimulus passes the gate and a combinator (dedupe, debounce), then an action prompt runs and its result is delivered or wakes the Autonomic. Control-plane ops `reflex.*`; CLI [`rax reflex`](/reference/cli/#rax-reflex) and `rax cortex reflex`. `rax autonomic` is a deprecated alias of `rax reflex`.
- **Bot**: see **Autonomic**. Search word for a persistent agent: `autonomic.*` ops, `rax bot`, `rax cortex autonomic`.
- **Trigger**: see **Reflex**. Search word for the WHEN of an automation: `reflex.*` ops, `rax reflex`, `rax cortex reflex`. Not the dry-run command [`rax trigger simulate`](/reference/cli/#rax-trigger).
- **Automation**: see **Reflex**. Search word for a stimulus-driven job: `reflex.*` ops, `rax reflex`, `rax cortex reflex`.
- **[Cortex](/concepts/how-it-fits/#cortex)**: the local-first visual studio and control plane for building, chatting with and inspecting agents.
- **[rax](/concepts/how-it-fits/#rax)**: the command-line tool.
