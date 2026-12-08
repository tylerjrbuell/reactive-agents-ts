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
  - features/a2a-protocol
  - cookbook/multi-agent-patterns
  - reference/builder-api/integrations
---

## Overview

Sub-agents allow a parent agent to delegate subtasks to specialized child agents. Rather than handling every step itself, a parent agent can spawn a focused child agent with its own tools, persona, and iteration budget.

Two delegation modes exist:

- **Static sub-agents** — configured at build time via `.withAgentTool()`. The sub-agent is always available as a named tool.
- **Dynamic sub-agents** — spawned at runtime via the `spawn-agent` tool. The parent LLM decides when to spawn and what configuration to use.

Static sub-agents have no declarative `createAgent` config key yet, so their examples are builder-only. Dynamic sub-agents do: `dynamicSubAgents` in an agent file takes the same keys as `.withDynamicSubAgents()` (see [Model and tool policy](#model-and-tool-policy-for-dynamic-sub-agents)).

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

Use static sub-agents when:
- The sub-agent's purpose is fixed and known at build time
- You want consistent, optimized behavior for a specific task type
- You need tight control over which tools the sub-agent can access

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

Use dynamic sub-agents when:
- The sub-agent's purpose depends on runtime task content
- The parent needs to create differently-specialized agents for different subtasks
- You want the parent to have full flexibility in delegation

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
- **Inherited judgment and safety constraints** (v0.15): a sub-agent now runs under the parent's `taskContract`, `fabricationGuard`, `grounding`, and `approvalPolicy` instead of unconstrained. Its answer is judged against the same contract and fabrication guard, and its claims are grounded like the parent's. A sub-agent has no durable store, so a `detach` parent approval policy is coerced to block/deny-by-default in the child: a `requiresApproval` tool it calls is refused rather than run unattended. This holds for both kinds: `.withAgentTool()` sub-agents and dynamic `spawn-agent` children. Earlier releases passed these four only to `spawn-agent` children, so a `.withAgentTool()` sub-agent could run a tool the parent gates without approval.
- **Attributed logging** (v0.15): each child's log lines carry a depth- and name-tagged prefix (`  │ researcher · `) instead of a flat indent shared by every nested child, and a delegation is framed with `▶ delegate → <name>: <task>` / `◀ <name> ✓/✗ — <tokens> tok, <ms>ms` markers so you can tell where one child's block starts and ends.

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

## Model and tool policy for dynamic sub-agents

By default a dynamic child runs on the parent's model and may use whatever the parent may use. `.withDynamicSubAgents()` takes three optional keys to control that. With none set, spawning is unchanged.

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withModel("claude-sonnet-4-5")
  .withDynamicSubAgents({
    model: "claude-haiku-4-5",                            // default child model
    allowedModels: ["claude-haiku-4-5", "claude-sonnet-4-5"], // what the parent LLM may pick per spawn
    tools: { allow: ["web", "file-read"], deny: ["shell-execute"] },
  })
  .build();
```

The same keys work in an agent file, under `dynamicSubAgents`:

```json
{
  "dynamicSubAgents": {
    "maxIterations": 5,
    "model": "claude-haiku-4-5",
    "allowedModels": ["claude-haiku-4-5", "claude-sonnet-4-5"],
    "tools": { "allow": ["web", "file-read"], "deny": ["shell-execute"] }
  }
}
```

| Key | Meaning |
|---|---|
| `model` | The model a child runs on when the spawn call names none. Same provider as the parent. |
| `allowedModels` | The models the parent's LLM may choose per spawn. Unset: it cannot choose. |
| `tools.allow` | Narrows what a child may use. An empty list allows no tools. Toolset aliases such as `web` expand as in `builtins`. |
| `tools.deny` | Tools a child never gets. Deny always wins over `allow` and over the parent's own tool surface. |

### Which model a child runs on

The order is: the spawn call's `model`, then the configured `model`, then the parent's model.

- `spawn-agent` and `spawn-agents` get an enumerated `model` parameter only when `allowedModels` is set. The parent's LLM sees the list and can pick only from it.
- A model outside the list is refused, and so is any `model` argument when `allowedModels` is unset. The refusal is returned to the parent's LLM as a failed spawn result naming the model and the allowed list, so it can retry. No child starts and nothing is thrown.
- Match is exact (case-sensitive). The configured `model` need not appear in `allowedModels`.
- A child that is itself allowed to delegate gets the same `allowedModels` list.

### Which tools a child may use

- Deny always wins. `allow` can only narrow what the parent permits, never widen it.
- The `tools` list the parent's LLM passes on a spawn call can only narrow further.
- Kernel meta-tools (`final-answer`, `recall`, and the other meta-tools) are not governed by the policy, so a child can always finish.
- A requested tool that is unavailable is named in the spawn result instead of being dropped silently. If some requested tools are permitted, the child starts with those and the result notes what was dropped. If none are permitted, no child starts and the result says so.
- A child is offered `spawn-agent` and `spawn-agents` only when it really has them: nesting needs `maxRecursionDepth`, and the policy must permit the tools. A request for a delegation tool the child does not have is dropped with a note, rather than failing later with "Tool not found".

To keep children read-only on the web, for example, deny the toolsets you do not want:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withDynamicSubAgents({ tools: { deny: ["web", "shell-execute"] } })
  .build();
```

Implementation reference: `DynamicSubAgentOptions` and `toolPolicyGate()` in `packages/runtime/src/builder/build-effect/sub-agent-delegation-policy.ts`, `resolveSpawnModel()` and `reportRequestedTools()` in `packages/tools/src/adapters/spawn-delegation-guard.ts`.

---

## Read-only sub-agents

`access: "read-only"` keeps a child to tools that are positively declared read-only. The default is `"inherit"`: the child toolset is unchanged.

```typescript
import { ReactiveAgents } from "reactive-agents";

const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  // Dynamic children: every spawned child is read-only.
  .withDynamicSubAgents({ tools: { access: "read-only" } })
  // Static child: this one tool-agent is read-only.
  .withAgentTool("auditor", {
    name: "Auditor",
    description: "Reads and reports; changes nothing",
    tools: ["file-read", "web-search"],
    access: "read-only",
  })
  .build();
```

Where you can set it:

| Surface | Key |
|---|---|
| `.withDynamicSubAgents(options)` | `tools: { access: "read-only" }` |
| Agent file, dynamic children | `dynamicSubAgents.tools.access` |
| `spawn-agent` / `spawn-agents` call (the parent's model passes it; per task for `spawn-agents`) | `access` |
| `.withAgentTool(name, config)` | `access` |
| Agent file, static children | `agentTools[].agent.access` |

Rules:

- **Tighten only.** A spawn call's `access` can narrow the developer default, never loosen it. A read-only child's own children stay read-only.
- **Every tool source is filtered:** the child's own built-ins, the MCP and custom tools it inherits from the parent, and the `tools` the spawn call names.
- **An unannotated tool is excluded, never guessed.** A tool counts as read-only only when it declares `mutatesExternalState: false` and does not require approval.
- **MCP annotations are not trusted by default.** An MCP tool's `readOnlyHint` counts only when you mark the server or tool `readOnly`, or set `trustAnnotations`, as described in [What a policy gates](/guides/durable-hitl/#what-a-policy-gates).
- **The parent's model is told.** When the filter removes a tool the parent named, the spawn result says so. A spawn left with no usable tool starts no child.

`access` limits which tools a child holds. It is a tool filter, not an OS-level sandbox.

Implementation reference: `filterToolsByAccess()` in `packages/tools/src/adapters/sub-agent-access.ts`, and the runtime's `sub-agent-access.ts` in `packages/runtime/src/builder/build-effect/`.

---

## The child charter

Every delegated child now starts with a charter in its system prompt, in place of the bare sub-agent directive. The charter tells the child:

- it is a delegate of the named parent, with the parent's task (cut to 200 characters) and its own task;
- its answer goes back to the parent as a tool result, and the parent cannot answer follow-up questions;
- which tools it holds (the real final tool names) and whether they are read-only;
- to reply with `FINAL ANSWER:` followed by findings with raw values and sources, then a `BLOCKED:` line naming anything it could not do (`BLOCKED: none` if nothing) and a confidence of low, medium or high.

The `FINAL ANSWER:` protocol and the parent-context block are unchanged. The charter is on by default and is a prompt change. `.withDynamicSubAgents({ charter: false })` (agent file `dynamicSubAgents.charter`) restores the plain sub-agent directive. An ablation (a measured comparison on delegating tasks) is in progress, so no lift is claimed.
Implementation reference: `buildSubAgentCharter()` in `packages/tools/src/adapters/sub-agent-access.ts`, `composeCharterPrompt()` in `packages/runtime/src/builder/build-effect/sub-agent-access.ts`.

---

## Watching and steering live children

A `runStream()` handle exposes the sub-agents that run has started. Children started by `spawn-agent`, `spawn-agents` and `.withAgentTool()` each register under a stable id for as long as they run.

```typescript
const handle = agent.runStream("Audit the repo and summarise findings");

const timer = setInterval(() => {
  for (const child of handle.children()) {
    // child: { id, name, task, status, startedAt }
    if (child.name === "auditor") handle.child(child.id)?.steer("Skip the test folder");
  }
}, 1000);

for await (const event of handle) {
  if (event._tag === "StreamCompleted") clearInterval(timer);
}
```

| Call | Meaning |
|---|---|
| `handle.children()` | The live children of this run, oldest first: `id`, `name`, `task`, `status`, `startedAt`. Empty when none run. |
| `handle.child(id)` | Control one live child, or `undefined` when this run has no such live child (another run's child, or one that ended). |
| `child.steer(text)` | Queue guidance. It reaches the child's next iteration like a top-level [steer](/reference/builder-api/agent-sessions-and-control/#steerrunid-string-text-string-steeringreceipt--runhandlesteertext); returns a `SteeringReceipt`. |
| `child.stop(reason?)` | Graceful stop: the child ends at its next boundary with a failed result. |
| `child.pause()` / `child.resume()` | Pause or resume the child. |
| `child.status()` | Current run-control status. |

- Only the spawning run's handle can reach its children. A child's own children are held by that child's run.
- A parent stop, terminate or pause still reaches its children.
- The child's steering and control requests appear on the event bus under the child's task id (`UserSteeringQueued`, `UserSteeringApplied`, `RunControlRequested`, `RunControlApplied`).
- The child's id is its run id, `<parentRunId>.<name>-<8hex>`. It is the `runId` on its `AgentStarted` / `AgentCompleted` events and in the run tree, and what `handle.children()` returns. The result object also carries it as `childId`, stripped from the text the parent's model sees.
- No new child-lifecycle events were added: `AgentStarted` and `AgentCompleted` already carry `parentRunId`, `rootRunId` and `depth`.

Not built yet: model-facing tools (check, steer, stop, await a child) for the parent's model, a background spawn (the spawn call still blocks until the child ends), and a Cortex live-children view. Today only your code, through the handle, can steer a child.

Implementation reference: `ChildAgents` in `packages/runtime/src/child-agents.ts`; `children()` / `child(id)` on `RunHandle` in `packages/runtime/src/run-controller.ts`.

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

When context forwarding falls short, use these patterns:

- **Embed context in instructions** — pass critical data directly in the `instructions` field of `spawn-agent`. The parent LLM can summarize key findings inline before delegating.
- **Keep sub-agent tasks narrow** — design sub-agents for single-purpose tasks that do not require parent history. The less context a sub-agent needs, the less forwarding matters.
- **Use the `tools` whitelist** — constrain the sub-agent to only the tools it needs. This reduces token usage and prevents the sub-agent from taking actions outside its scope.
- **Summarize before delegating** — instruct the parent agent (via system prompt or persona) to produce a concise summary of relevant findings in its thought step before spawning a sub-agent.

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

### Dynamic Persona via `spawn-agent`

## Performance Considerations

Sub-agent delegation adds overhead. Understand the costs before adopting this pattern:

- **Delegation overhead** — delegate mode runs approximately 4x more expensive than a solo agent for simple tasks. Each delegation involves additional LLM calls for spawning and a full sub-agent execution cycle.
- **Small model limitations** — models smaller than ~8B parameters often struggle with sub-agent tasks. They tend to hallucinate results or fail tool calls when operating as a sub-agent. Use capable models (7B+ instruction-tuned, or hosted providers) for sub-agent roles.
- **`maxIterations` for sub-agents** — defaults to `3` for `.withAgentTool()` sub-agents and `4` for dynamic ones when not set; the configured value is fully honored with no internal cap. Recommended range is 3–7: sub-agent tasks should be narrow and focused. A high iteration count on a sub-agent signals the task scope is too broad.
- **When not to use sub-agents**:
  - Single-step lookups (one tool call is sufficient)
  - Tasks where the parent already has all required context
  - Cost-sensitive scenarios where the 4x overhead is not justified
  - Simple transformations or calculations that a tool handles directly

## What's Next

- [Multi-Agent Patterns](/cookbook/multi-agent-patterns/) — specialization, coordination, and dynamic spawning patterns built on sub-agents
- [A2A Protocol](/features/a2a-protocol/) — cross-machine agent delegation, for when sub-agents outgrow a single process
- [Agent Skills](/guides/agent-skills/) — persona and instruction injection, complementary to persona control here
