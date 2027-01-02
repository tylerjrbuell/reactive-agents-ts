---
title: Working with Sub-Agents
type: how-to
mixed: true
description: >-
  Delegate tasks to specialized sub-agents with persona control and context
  forwarding
sidebar:
  order: 13
topic: agents
updated: "0.19"
related:
  - guides/sub-agent-tools-and-charter
  - guides/sub-agent-background-and-steering
  - cookbook/multi-agent-patterns
  - reference/builder-api/integrations
---

## Overview

Sub-agents allow a parent agent to delegate subtasks to specialized child agents. Rather than handling every step itself, a parent agent can spawn a focused child agent with its own tools, persona, and iteration budget.

Two delegation modes exist:

- **Static sub-agents** — configured at build time via `.withAgentTool()`. The sub-agent is always available as a named tool.
- **Dynamic sub-agents** — spawned at runtime via the `spawn-agent` tool. The parent LLM decides when to spawn and what configuration to use.

Static sub-agents have no declarative `createAgent` config key yet, so their examples are builder-only. Dynamic sub-agents do: `dynamicSubAgents` in an agent file takes the same keys as `.withDynamicSubAgents()` (see [Model and tool policy](/guides/sub-agent-tools-and-charter/#model-and-tool-policy-for-dynamic-sub-agents)).

Both modes run fully within the parent's execution context: as of v0.14, a child forks into the **parent's fiber tree** rather than running as a detached worker. The child agent executes, produces a result, and that result is returned to the parent as a tool call observation. See [Lifecycle, cancellation, and supervision](#lifecycle-cancellation-and-supervision) for what that buys you.

---

## Static vs Dynamic Sub-Agents

### Static Sub-Agents (build-time)

Register a sub-agent as a named tool when its purpose is known at build time:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withAgentTool("data-analyst", {
    name: "Data Analyst",
    description: "Analyzes data and produces summaries",
    provider: "anthropic",
    maxIterations: 5,
    tools: ["file-read", "web-search"],
    persona: { role: "Data Analyst", instructions: "Focus on statistical patterns" },
  })
  .build();
```

The parent LLM can call `data-analyst` as a tool, passing a task description. The sub-agent executes with the configured tools and persona, then returns its result.

### Dynamic Sub-Agents (runtime via `spawn-agent`)

Enable the `spawn-agent` tool to let the parent LLM create specialized agents on demand:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withDynamicSubAgents()  // enables spawn-agent tool
  .build();
// Parent LLM decides to spawn and configures at runtime
```

The parent LLM generates the sub-agent's configuration (tools, persona, task) dynamically based on what the current task requires. This is useful when the type of sub-agent needed cannot be known in advance.

### Decision Tree

| Question | Answer | Mode |
|---|---|---|
| Is the sub-agent's purpose known at build time? | Yes | Static (`.withAgentTool()`) |
| Does the parent need to create agents dynamically? | Yes | Dynamic (`.withDynamicSubAgents()`) |
| Do you need consistent, repeatable sub-agent behavior? | Yes | Static |
| Does the sub-agent's role depend on the task at hand? | Yes | Dynamic |

---

## Lifecycle, Cancellation, and Supervision

Sub-agents are part of the parent run, not fire-and-forget workers (v0.14):

- **Structured concurrency** — each child's execution is forked into the parent's fiber tree. `agent.terminate()` interrupts in-flight sub-agents along with the parent; no orphaned workers keep burning tokens after the run is killed.
- **Truthful failure** — a child that fails returns a `success: false` observation to the parent instead of a fabricated success. The parent LLM sees the failure and can retry, re-scope, or route around it.
- **Observable on the parent's bus** — child lifecycle events are published on the parent's shared EventBus tagged with `parentAgentId`, so subscriptions and the trace bridge attribute them to the delegating parent. Traces correlate across the delegation via a shared root run id plus the child's depth.
- **Recursion cap** — every delegation carries a depth counter (0 at the root). By default delegation is **flat**: children get no spawn tools, so they cannot sub-delegate. Nesting is opt-in — set `.withDynamicSubAgents({ maxRecursionDepth })` explicitly, and children can spawn only while their depth stays below the cap. A spawn at the cap is refused with a tool-result observation the model can route around — never a thrown error.
- **Inherited judgment and safety constraints** (v0.15): a sub-agent now runs under the parent's `taskContract`, `fabricationGuard`, `grounding`, and `approvalPolicy` instead of unconstrained. Its answer is judged against the same contract and fabrication guard, and its claims are grounded like the parent's. The approval judge settings reach the child too: an `answer-for-me` posture, the judge model and the judge timeout. A sub-agent has no durable store. If you set `mode: "detach"` yourself and give no `onApprove`, a gated call in the child [waits live](/guides/durable-hitl/#live-approval-no-durable-store) for a person. Otherwise the child runs in block mode, including under the `detach` a durable agent uses by default: `onApprove` decides, and with no decider the call is refused. This holds for both `.withAgentTool()` sub-agents and dynamic `spawn-agent` children.
- **A child never gets more trust than its parent** — the child's approval posture can only stay the same or get stricter, and it can use only the parent's [trust grants](/reference/cli/policy-and-trust/) that fit its posture, access, tools and workspace. It cannot create, widen or revoke a grant. A child with `access: "read-only"` runs read-only.
- **Attributed logging** (v0.15): each child's log lines carry a depth- and name-tagged prefix (`  │ researcher · `), and a delegation is framed with `▶ delegate → <name>: <task>` / `◀ <name> ✓/✗` markers.

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withDynamicSubAgents({ maxIterations: 5, maxRecursionDepth: 2 }) // opt in to one level of nesting
  .build();
```

---

## Context Forwarding — What Is Forwarded

When a parent delegates to a sub-agent, the framework automatically forwards context to help the child agent understand the broader task:

- **Parent tool results** — extracted from the parent's recent tool results / working context (agents persist notes via the **`recall`** meta-tool)
- **Parent working memory** — recent entries from the parent's working memory store
- **Combined prefix** — the above is composed into a `systemPrompt` prefix injected into the sub-agent, capped at 2000 characters (truncated oldest-first when over limit)

For the `spawn-agent` tool, the parent LLM can also pass:

- `tools` — a whitelist of tool names the sub-agent is allowed to use
- `role`, `instructions`, `tone` — persona steering applied to the spawned agent

### Which tools a spawned child gets

A `spawn-agent` or `spawn-agents` child spawned **without** a `tools` list inherits exactly the tools its parent may use:

- the parent's `allowedTools`, when the parent set one;
- otherwise the parent's `builtins` opt-in plus every tool the parent registered, such as custom `.withTools({ tools })` tools and `shell-execute` when the parent has `terminal` on.

The parent's MCP tools reach the child through the parent's connections, as before. Tools that only the parent registered run through the parent's tool service, so the parent's shell command policy still applies to the child's calls. Some tools are never inherited: meta tools (the child has its own), delegation tools (`spawn-agent`, `spawn-agents` and `.withAgentTool()` agents; nesting stays opt-in through `maxRecursionDepth`), and `request_user_input`. A `tools` list on the spawn call narrows the child to those names, as before. Before 0.20, a child spawned without `tools` started with meta tools only.

This applies to dynamic `spawn-agent` children. A `.withAgentTool()` sub-agent uses the `tools` you configure for it.

Implementation reference: `buildParentContextPrefix()`, `MAX_PARENT_CONTEXT_CHARS = 2000`, and `ALWAYS_INCLUDE_TOOLS` in `packages/tools/src/adapters/agent-tool-adapter.ts`.

---

## Model, tool and charter policy

A dynamic child runs on the parent's model and may use whatever the parent may use, unless you set `model`, `allowedModels`, `tools` or `charter` on `.withDynamicSubAgents()`. See [Control a sub-agent's tools and charter](/guides/sub-agent-tools-and-charter/):

- [Model and tool policy for dynamic sub-agents](/guides/sub-agent-tools-and-charter/#model-and-tool-policy-for-dynamic-sub-agents)
- [Read-only sub-agents](/guides/sub-agent-tools-and-charter/#read-only-sub-agents)
- [The child charter](/guides/sub-agent-tools-and-charter/#the-child-charter)

---

## Watching, steering and background children

A `runStream()` handle lists live children (`handle.children()`) and steers, stops, pauses or resumes one (`handle.child(id)`). `spawn-agent` takes `background: true`, and the parent's model manages those children with `manage-agents`. See [Run sub-agents in the background and steer them](/guides/sub-agent-background-and-steering/):

- [Watching and steering live children](/guides/sub-agent-background-and-steering/#watching-and-steering-live-children)
- [Background sub-agents and `manage-agents`](/guides/sub-agent-background-and-steering/#background-sub-agents-and-manage-agents)

---

## Cost ceiling across delegation

With a strict ceiling, `.withBudget({ costLimit, strict: true })`, children draw on what the parent has left, not a fresh allowance. A child runs under a strict ceiling of the parent's remaining `costLimit`, shares the parent's `withModelPricing` prices, and is not started when the allowance is spent (the parent's model gets a failed spawn result it can route around). A child's unpriced spend keeps the parent's cost marked incomplete. See [Strict cost ceiling](/features/cost-tracking/#strict-cost-ceiling).

**Batches.** A `spawn-agents` call with n children gives each an equal share, `floor(remaining / n)` to a millionth of a dollar, so shares sum to at most the remainder. A share of 0 refuses the spawn. A single spawn takes the whole remainder.

Known limitation: `.withAgentTool()` children called in parallel as separate tool calls are not a batch; each reads the full remainder, so together they can pass the ceiling.

---

## Context Forwarding — Known Limitations

The current context forwarding mechanism has constraints to be aware of when designing sub-agent workflows:

- **2000 character cap** — forwarded context exceeding 2000 characters is truncated. Oldest entries are dropped first.
- **No full parent thread** — sub-agents receive extracted tool results and a short forwarded slice, not the parent's full message history or everything stored through **`recall`**.
- **No memory inheritance** — sub-agents start with fresh memory. They do not inherit the parent's episodic or semantic memory stores.
- **Sub-agents re-fetch data** — if the parent fetched a URL or file, the sub-agent will re-fetch that resource unless the data is explicitly included in the forwarded context.

---

## Workarounds for Context Limitations

- **Embed context in instructions** — pass critical data in the `instructions` field of `spawn-agent`.
- **Keep sub-agent tasks narrow** — the less context a sub-agent needs, the less forwarding matters.
- **Use the `tools` whitelist** — constrain the sub-agent to the tools it needs; this also saves tokens.
- **Summarize before delegating** — have the parent produce a concise summary of findings before spawning.

---

## Persona Control

Personas give sub-agents a defined role, background, and behavioral style. This is especially useful for specialized sub-agents where you want consistent behavior.

### Static Persona

Configure a persona at build time with `.withAgentTool()`:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withAgentTool("security-auditor", {
    name: "Security Auditor",
    description: "Reviews code for security vulnerabilities",
    provider: "anthropic",
    maxIterations: 6,
    tools: ["file-read"],
    persona: {
      role: "Security Auditor",
      background: "Expert in OWASP top 10 and common injection vulnerabilities",
      instructions: "Flag any potential injection vulnerabilities. Be thorough and cite specific lines.",
      tone: "formal",
    },
  })
  .build();
```

### Dynamic Persona via `spawn-agent`

When using dynamic sub-agents, the parent LLM generates persona parameters at runtime based on the task:

| Parameter | Description | Example value |
|---|---|---|
| `role` | The sub-agent's functional role | `"Data Analyst"`, `"Code Reviewer"` |
| `instructions` | Task-specific guidance for this invocation | `"Summarize the error patterns in this log"` |
| `tone` | Behavioral style | `"formal"`, `"concise"`, `"detailed"` |
| `background` | Domain expertise context | `"Expert in distributed systems"` |

The parent LLM selects these values based on the subtask it is delegating. For example, a research agent might spawn a `"Citation Verifier"` sub-agent with instructions specific to the sources it found.

---

### Structured Input Parameters (typed per-call arguments)

By default, `withAgentTool` exposes a single free-form `input` string argument. When the parent LLM needs to pass **structured, dynamic variables** per invocation — e.g. a repo name, PR number, file path, or focus area — declare `parameters` on the sub-agent config. Each entry is a `ToolParameter` (name, type, description, required, optional enum/default), reusing the same type as `withTools()` custom tool schemas.

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withAgentTool("review-pr", {
    name: "PR Reviewer",
    description: "Reviews a pull request for a given focus area",
    systemPrompt: "You are a meticulous code reviewer. Return concrete, line-referenced findings.",
    tools: ["file-read", "web-search"],
    parameters: [
      {
        name: "repo",
        type: "string",
        description: "Repository owner/repo",
        required: true,
      },
      {
        name: "prNumber",
        type: "number",
        description: "Pull request number",
        required: true,
      },
      {
        name: "focus",
        type: "string",
        description: "Review focus area",
        required: false,
        enum: ["security", "performance", "style"],
      },
    ],
  })
  .build();
```

The parent LLM then calls the tool with typed arguments:

```text
// Generated dynamically by the parent LLM:
toolCall("review-pr", { repo: "owner/repo", prNumber: 42, focus: "security" });
```

**Rules:**
- `input` remains available as a catch-all free-form argument even when `parameters` is declared.
- Duplicate parameter names are not allowed — the schema deduplicates.
- `parameters` is optional; omitting it preserves the previous single-`input` behavior exactly.

**Parameters as a JSON Schema.** `parameters` also accepts a JSON Schema object. A schema is plain data, so it is saved with the agent in `AgentConfig` (`agentTools[].agent.parameters`) and can be edited in a UI. A `ToolParameter` list is stored as the equivalent object schema in `toConfig()`.

```typescript
import { ReactiveAgents } from "reactive-agents";

const builder = ReactiveAgents.create().withProvider("anthropic").withAgentTool("review-pr", {
  name: "PR Reviewer",
  parameters: {
    type: "object",
    properties: {
      repo: { type: "string", description: "owner/repo" },
      prNumber: { type: "integer", minimum: 1 },
    },
    required: ["repo", "prNumber"],
    additionalProperties: false,
  },
});
```

The parent model sees each top-level property as a tool parameter. A JSON Schema is also checked on every call: arguments that break it fail the tool call with a `SubAgentInputError` that names each violation (`$.prNumber: expected integer, got string`), and no sub-agent runs. `input`, `message` and `tools` stay available as catch-all arguments even with `additionalProperties: false`. A schema the validator cannot check (an unsupported keyword, or a non-object `type`) throws a `SubAgentParametersError` when you call `.withAgentTool()`. It supports the same JSON Schema subset as `.withOutputSchema()`.

## Performance Considerations

Sub-agent delegation adds overhead. Understand the costs before adopting this pattern:

- **Delegation overhead** — delegate mode runs approximately 4x more expensive than a solo agent for simple tasks: extra LLM calls for spawning plus a full sub-agent run.
- **Small model limitations** — models under ~8B often hallucinate results or fail tool calls as sub-agents. Use capable models (7B+ instruction-tuned, or hosted).
- **`maxIterations` for sub-agents** — defaults to `3` for `.withAgentTool()` sub-agents and `4` for dynamic ones when not set; the configured value is fully honored with no internal cap. Recommended range is 3–7: sub-agent tasks should be narrow and focused. A high iteration count on a sub-agent signals the task scope is too broad.
- **When not to use sub-agents**:
  - Single-step lookups (one tool call is sufficient)
  - Tasks where the parent already has all required context
  - Cost-sensitive scenarios where the 4x overhead is not justified
  - Simple transformations or calculations that a tool handles directly

## What's Next

- [Control a sub-agent's tools and charter](/guides/sub-agent-tools-and-charter/) — model and tool policy, read-only access, the delegate charter
- [Run sub-agents in the background and steer them](/guides/sub-agent-background-and-steering/) — live children and `manage-agents`
- [Multi-Agent Patterns](/cookbook/multi-agent-patterns/) — specialization, coordination, and dynamic spawning patterns built on sub-agents
- [A2A Protocol](/features/a2a-protocol/) — cross-machine agent delegation, for when sub-agents outgrow a single process
- [Agent Skills](/guides/agent-skills/) — persona and instruction injection, complementary to persona control here
