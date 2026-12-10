---
title: Control a Sub-Agent's Tools and Charter
type: how-to
description: >-
  Choose the model a dynamic sub-agent runs on, limit its tools, make it
  read-only, and give it a delegate charter
sidebar:
  order: 14
topic: agents
updated: "0.20"
related:
  - guides/sub-agents
  - guides/sub-agent-background-and-steering
  - reference/builder-api/integrations
---

This page covers what a sub-agent may use: its model, its tools, read-only access and the delegate charter. For what sub-agents are and how they delegate, start with [Working with Sub-Agents](/guides/sub-agents/).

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

## Blocking spawn timeout

A blocking `spawn-agent` call times out after 10 minutes and `spawn-agents` after 15. For a longer or shorter limit, set `.withDynamicSubAgents({ timeoutMs })` (agent file `dynamicSubAgents.timeoutMs`). It applies to the parent's spawn tools and to the spawn tools of nested children. On expiry the call fails and its children are interrupted. `background: true` spawns are not affected.

---

## The child charter

With `charter: true`, a delegated child starts with a charter in its system prompt, in place of the bare sub-agent directive. The charter tells the child:

- it is a delegate of the named parent, with the parent's task (cut to 200 characters) and its own task;
- its answer returns to the parent as a tool result, with no follow-up;
- which tools it holds (the real final tool names) and whether they are read-only;
- to reply with `FINAL ANSWER:` followed by findings with raw values and sources, then a `BLOCKED:` line naming anything it could not do (`BLOCKED: none` if nothing) and a confidence of low, medium or high.

The charter is opt-in: `.withDynamicSubAgents({ charter: true })` (agent file `dynamicSubAgents.charter`). Across three model tiers it showed no resolvable lift, so it is not default. Its one clear effect: on cogito:14b, children stopped calling write tools (8 of 20 runs without, 0 of 20 with). To stop child side effects, use `tools: { access: "read-only" }`.

On the other two tiers the second measurement (`wiki/Experiments/2026-12-08-subagent-charter-ablation.md`, re-gate) found no lift. `claude-haiku-5-5` read 10 percentage points lower with the charter (60% against 70%), inside the 13-point gap between two identical charter-off arms. `qwen3:latest` also read 10 points lower (40% against 50%, Fisher p = 1.0). The runs are small (10 to 40 per arm), so neither gap is a resolvable effect.

Implementation reference: `buildSubAgentCharter()` in `packages/tools/src/adapters/sub-agent-access.ts`, `composeCharterPrompt()` in `packages/runtime/src/builder/build-effect/sub-agent-access.ts`.

## What's Next

- [Working with Sub-Agents](/guides/sub-agents/): delegation modes, lifecycle and persona control
- [Run sub-agents in the background and steer them](/guides/sub-agent-background-and-steering/): live children, `manage-agents` and background spawns
