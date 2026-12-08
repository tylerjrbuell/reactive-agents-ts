---
name: multi-agent-orchestration
description: Compose multiple agents as callable tools, spawn dynamic sub-agents at runtime, and wire remote A2A agents into a coordinated pipeline.
compatibility: Reactive Agents TypeScript projects using @reactive-agents/*
metadata:
  author: reactive-agents
  version: "2.0"
  tier: "capability"
---

# Multi-Agent Orchestration

## Agent objective

Produce a builder with agent tools registered so an agent can delegate subtasks to specialized sub-agents and integrate their results.

## When to load this skill

- Building a lead agent that coordinates specialist sub-agents
- Splitting complex tasks across research, writing, coding, or review agents
- Connecting to remote agents via A2A protocol
- Allowing the agent to dynamically spawn sub-agents at runtime based on task needs

## Implementation baseline

```ts
import { ReactiveAgents } from "@reactive-agents/runtime";

// Lead agent with registered sub-agents as tools
const agent = await ReactiveAgents.create()
  .withName("lead")
  .withProvider("anthropic")
  .withReasoning({ defaultStrategy: "plan-execute-reflect", maxIterations: 20 })
  .withAgentTool("researcher", {
    name: "Research Agent",
    description: "Gathers information, reads web pages, and synthesizes findings",
    maxIterations: 12,
    tools: ["web-search", "http-get", "checkpoint"],
  })
  .withAgentTool("coder", {
    name: "Code Agent",
    description: "Writes, tests, and refactors TypeScript code",
    maxIterations: 15,
    tools: ["file-read", "file-write", "code-execute"],
  })
  .withAgentTool("reviewer", {
    name: "Review Agent",
    description: "Reviews code for correctness, style, and security issues",
    maxIterations: 8,
    tools: ["file-read"],
  })
  .withTools({ allowedTools: ["researcher", "coder", "reviewer", "checkpoint", "final-answer"] })
  .withSystemPrompt(`
    You coordinate a team of specialists. Delegate tasks to the appropriate agent.
    Always checkpoint results from sub-agents before continuing to the next phase.
  `)
  .build();
```

## Key patterns

### withAgentTool() — register a named sub-agent

```ts
.withAgentTool("analyst", {
  name: "Data Analyst",                        // display name for the agent
  description: "Analyzes datasets and produces statistics",  // tool description shown to LLM
  provider: "anthropic",                       // defaults to parent's provider
  model: "claude-haiku-4-5-20251001",          // use a cheaper model for sub-tasks
  maxIterations: 10,                           // sub-agent iteration limit
  tools: ["file-read", "code-execute"],        // tools available to sub-agent
})
```

The sub-agent runs as a tool call — the LLM calls it with a task description and receives the result.

### Dynamic sub-agents (runtime spawning)

```ts
.withDynamicSubAgents({ maxIterations: 8 })
// Enables spawning ad-hoc agents at runtime.
// The agent can dynamically create and call sub-agents based on task needs.
// Sub-agents inherit the parent's provider and model by default.
```

Tools of a spawned child: a `spawn-agent` / `spawn-agents` call **without** `tools` inherits what the parent may use (the parent's `allowedTools` when set, else its `builtins` opt-in plus its registered tools, including custom tools and `shell-execute` when the parent has `terminal` on; MCP tools come through the parent's connections). Parent-only tools run through the parent's tool service, so the parent's shell command policy applies. Never inherited: meta tools, delegation tools (`spawn-agent`, `spawn-agents`, `.withAgentTool()` agents) and `request_user_input`. A `tools` list on the spawn call narrows the child. Delegation is flat unless `.withDynamicSubAgents({ maxRecursionDepth })` opts in.

Model and tool policy (same keys in an agent file's `dynamicSubAgents`):

```ts
.withDynamicSubAgents({
  model: "claude-haiku-4-5",                                  // default child model (same provider)
  allowedModels: ["claude-haiku-4-5", "claude-sonnet-4-5"],   // parent LLM may pick one per spawn
  tools: { allow: ["web", "file-read"], deny: ["shell-execute"] },
})
```

- Child model = spawn call `model`, else configured `model`, else the parent's. `spawn-agent` / `spawn-agents` get an enumerated `model` parameter only when `allowedModels` is set; a model outside the list (or any `model` with no list) is refused with the allowed list in the result and no child starts.
- Tools: `deny` always wins; `allow` only narrows (empty `allow` = no tools); toolset aliases like `web` work in both; the parent LLM's per-spawn `tools` can only narrow further. Meta-tools are not governed. Requested tools the child cannot have are named in the result; none permitted = no child starts.
- A child is offered `spawn-agent` / `spawn-agents` only when it really has them (needs `maxRecursionDepth` and policy permission).

Read-only children: `access: "read-only"` keeps a child to tools positively declared read-only. Set it with `.withDynamicSubAgents({ tools: { access: "read-only" } })` (agent file `dynamicSubAgents.tools.access`), `.withAgentTool(name, { ..., access: "read-only" })` (agent file `agentTools[].agent.access`), or the `access` argument of a `spawn-agent` / `spawn-agents` call. A spawn call can only tighten the developer default, and a read-only child's own children stay read-only. Every tool source is filtered; an unannotated tool is excluded, never guessed; an MCP `readOnlyHint` counts only when you mark the server or tool `readOnly` or set `trustAnnotations`. Default is `"inherit"`.

Child charter (opt-in, `charter: true`): the child's system prompt opens with a charter (it is a delegate of the parent, the parent task cut to 200 chars, its tool names, where its answer goes). The child ends with `FINAL ANSWER:` plus a `BLOCKED:` line (`BLOCKED: none` if nothing) and a confidence. It is off by default: a three-tier ablation found no resolvable lift, only fewer child write-tool calls on one tier. Use `tools.access: "read-only"` to stop child side effects.

Live children: a `runStream()` handle has `handle.children()` (`id` is the child's run id, `<parentRunId>.<name>-<8hex>`; `id`, `name`, `task`, `status`, `startedAt`) and `handle.child(id)` with `steer(text)`, `stop(reason?)`, `pause()`, `resume()`, `status()`. Only the spawning run's handle reaches its children.

Background spawn and `manage-agents`: `spawn-agent` and each `spawn-agents` task take `background: true` and return `{ childId, name, status: "running" }` at once (a blocking spawn is unchanged and hides `childId`). The parent's model then calls `manage-agents` with `action`: `list` (this run's children: id, name, status, task, elapsedMs, done; last 32 finished kept), `steer` (message a running child reads at its next iteration), `stop`, or `await` (one `id`, or all background children when `id` is omitted; `timeoutMs` default 60000, max 300000; results in the blocking spawn shape; on timeout the child keeps running). Only the run's own children are reachable. A run that ends interrupts unfinished background children, so `await` before answering. A background spawn is refused under `.withBudget({ strict: true })`. If `allowedTools` names `spawn-agent`, it must name `manage-agents` too. No new events: steering and stop use `UserSteering*` / `RunControl*`.

Cost: under `.withBudget({ costLimit, strict: true })` children draw on the parent's remaining allowance; a `spawn-agents` batch splits the remainder evenly (`floor(remaining / n)` each; a zero share refuses). `.withAgentTool()` children called in parallel as separate tool calls are not batched and each reads the full remainder.

### Remote agent via A2A

```ts
.withRemoteAgent("data-service", "http://data-agent:8000")
// Connects to a remote A2A agent at the given URL.
// Remote agent is exposed as a tool — called exactly like a local sub-agent.
// Remote agent must expose the A2A JSON-RPC interface (see a2a-agent-networking skill).
```

### Pipeline pattern: research → write → review

```ts
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withReasoning({ defaultStrategy: "plan-execute-reflect", maxIterations: 25 })
  .withAgentTool("researcher", {
    name: "Researcher",
    description: "Research a topic and return key findings",
    tools: ["web-search", "http-get", "checkpoint"],
  })
  .withAgentTool("writer", {
    name: "Writer",
    description: "Write a document given research findings",
    tools: ["file-write", "checkpoint"],
  })
  .withAgentTool("reviewer", {
    name: "Reviewer",
    description: "Review a document and return critique",
    tools: ["file-read"],
  })
  .withTools({ allowedTools: ["researcher", "writer", "reviewer", "final-answer"] })
  .withSystemPrompt(`
    1. Call researcher to gather information on the topic.
    2. Call writer with the research to produce the document.
    3. Call reviewer with the document path.
    4. Revise if the reviewer finds critical issues.
    5. Return final-answer when approved.
  `)
  .build();
```

### withAgentTool() parameters

| Parameter | Type | Notes |
|-----------|------|-------|
| `name` | `string` | Human-readable display name |
| `description` | `string` | Tool description shown to the orchestrating LLM |
| `provider` | `ProviderName` | Defaults to parent's provider |
| `model` | `string` | Defaults to parent's model — use cheaper models for sub-agents |
| `maxIterations` | `number` | Sub-agent iteration cap |
| `tools` | `string[]` | Tools available to the sub-agent |
| `systemPrompt`, `persona`, `parameters`, `requiresApproval`, `timeoutMs`, `maxCallsPerTool` | various | Optional; the sub-agent has no per-agent `strategy` option |

## Builder API reference

| Method | Notes |
|--------|-------|
| `.withAgentTool(name, opts)` | Registers a local sub-agent as a named tool |
| `.withDynamicSubAgents(opts?)` | Allows the agent to spawn sub-agents at runtime |
| `.withRemoteAgent(name, url)` | Connects to a remote A2A agent as a named tool |

## Pitfalls

- A `.withAgentTool()` sub-agent's `tools` are scoped to that sub-agent only; the parent's tool set does not propagate down. A dynamic `spawn-agent` child without a `tools` list does inherit the parent's usable tools (see above)
- Each sub-agent runs in an isolated context — it has no access to the parent's conversation history
- `withDynamicSubAgents` is open-ended — the agent can create arbitrary sub-agents, which can significantly increase costs
- Remote agents must be up and serving A2A requests at build time — connection failures surface during `.build()`
- Always include `"final-answer"` in the orchestrator's `allowedTools` or it cannot complete
