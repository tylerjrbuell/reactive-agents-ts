---
title: Run Sub-Agents in the Background and Steer Them
type: how-to
description: >-
  Watch live sub-agents, steer or stop them, and run them in the background
  with manage-agents
sidebar:
  order: 15
topic: agents
updated: "0.20"
related:
  - guides/sub-agents
  - guides/sub-agent-tools-and-charter
  - reference/builder-api/agent-runtime
---

This page covers sub-agents while they run: listing, steering and stopping them, and background spawns. For what sub-agents are and how they delegate, start with [Working with Sub-Agents](/guides/sub-agents/).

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

The Cortex [Run view](/features/cortex/tour/#run-view) lists a run's sub-agents in a read-only **Sub-agents** card; it does not steer, stop or pause them. Steering stays in code (`child.steer()`), and the parent's model gets the same controls through `manage-agents` (next section).

Implementation reference: `ChildAgents` in `packages/runtime/src/child-agents.ts`; `children()` / `child(id)` on `RunHandle` in `packages/runtime/src/run-controller.ts`.

## Background sub-agents and `manage-agents`

`spawn-agent` and each `spawn-agents` task take `background: true`; a top-level `background: true` on `spawn-agents` is the default for tasks that set none (a task's own value wins). The call returns at once with `{ childId, name, status: "running", next }`, where `next` tells the model to call `manage-agents` `await` before it answers, and the child keeps running while the parent continues. A blocking spawn is unchanged and still hides `childId`. A `spawn-agents` batch where every child failed or was refused fails the tool call with each child's reason.

The parent's model controls its children with one tool, `manage-agents`, with an `action`:

| Action | Meaning |
|---|---|
| `list` | This run's children: `id`, `name`, `status`, `task`, `elapsedMs`, `done`. Running and finished; the last 32 finished are kept. |
| `steer` | Send a message a running child reads at its next iteration. |
| `stop` | End a child. |
| `await` | Wait for one `id`, or for all background children when `id` is omitted, up to `timeoutMs` (default 60000, max 300000). Results come in the blocking spawn shape. On timeout the child keeps running. |

- Only this run's own children are reachable. A child cannot see its parent's children.
- A run that ends interrupts its unfinished background children, so the parent should `await` before it answers.
- A background spawn is refused under a strict cost ceiling (`.withBudget({ strict: true })`).
- If you set `allowedTools` and name `spawn-agent`, name `manage-agents` too.
- Steering and stopping use the existing `UserSteering*` and `RunControl*` events. No new events were added.

## What's Next

- [Working with Sub-Agents](/guides/sub-agents/): delegation modes, lifecycle and persona control
- [Control a sub-agent's tools and charter](/guides/sub-agent-tools-and-charter/): model and tool policy, read-only access, the delegate charter
