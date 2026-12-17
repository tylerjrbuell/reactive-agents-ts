---
title: Debrief & Chat
type: how-to
mixed: true
description: >-
  Structured run artifacts, post-run synthesis, and conversational interaction
  with agents.
sidebar:
  order: 19
topic: observability
related:
  - cookbook/chat-and-sessions
  - reference/builder-api/agent-result
---

## Overview

Every agent run now produces a structured debrief — a synthesized account of what was accomplished, what tools were used, what errors occurred, and what was learned. Between and during runs, `agent.chat()` lets you query the agent conversationally.

Three components work together:

| Component | What it does |
|-----------|-------------|
| `final-answer` tool | Hard-gates the ReAct loop when the task is done; declares format + confidence |
| `DebriefSynthesizer` | Post-run service: collects signals + one LLM call → `AgentDebrief` |
| `agent.chat()` | Conversational Q&A with adaptive routing (direct LLM or tool-capable) |

---

## The `final-answer` Tool

When reasoning is enabled, the agent sees a `final-answer` meta-tool — the sole terminator of the ReAct loop. Calling it hard-terminates the loop immediately — no more "FINAL ANSWER:" text matching:

```
final-answer({
  output: string,    // The deliverable — answer text, JSON, file path, etc.
  format: "text" | "json" | "markdown" | "csv" | "html",
  summary: string,   // Self-report of what was accomplished
  confidence?: "high" | "medium" | "low"
})
```

The tool appears once the agent has:
1. Run ≥ 2 iterations
2. Called at least one non-meta tool
3. Met all required tools (if `.withRequiredTools()` was used)
4. Has no pending errors

`result.terminatedBy` will be `"final_answer_tool"` when this path is taken, or `"final_answer"` for legacy text-regex fallback.

---

## AgentDebrief

Automatically synthesized after each run when both `.withMemory()` and `.withReasoning()` are enabled. The debrief has its own switch, `.withDebrief(enabled?)`, independent of memory. Unset, it follows `.withMemory()`. `.withDebrief()` turns it on with memory off (only the debrief table is written, to the memory database path) and `.withDebrief(false)` turns it off with memory on:

```typescript
interface AgentDebrief {
  outcome: "success" | "partial" | "failed" | "abstained"; // abstained = honest decline, not a failure
  summary: string;                    // 2-3 sentence narrative
  keyFindings: string[];
  errorsEncountered: string[];
  lessonsLearned: string[];           // Auto-written to ExperienceStore
  confidence: "high" | "medium" | "low";
  caveats?: string;
  toolsUsed: { name: string; calls: number; successRate: number }[];
  metrics: { tokens: number; duration: number; iterations: number; cost: number };
  rationale: readonly {               // Decision rationale per tool call (v0.11.x)
    iteration: number;
    decision: string;                 // "tool-selection"
    toolName?: string;
    rationale: { why: string; refs?: readonly string[]; confidence?: number };
  }[];
  markdown: string;                   // Pre-rendered Markdown — includes ## Decision Rationale
}
```

Access it from the run result:

```typescript
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withReasoning()
  .withMemory({ tier: "enhanced", dbPath: "./memory-db" })
  .build();

const result = await agent.run("Fetch the 5 latest commits from tylerjrbuell/reactive-agents-ts and summarize them");

if (result.debrief) {
  console.log(result.debrief.summary);
  // "Agent retrieved 5 commits from the repository, summarized..."

  console.log(result.debrief.markdown);
  // Full Markdown debrief with ## Summary, ## Key Findings, ## Tools Used, ## Metrics

  console.log(result.debrief.toolsUsed);
  // [{ name: "github/list_commits", calls: 1, successRate: 1 }]

  console.log(result.debrief.rationale);
  // [
  //   {
  //     iteration: 1,
  //     decision: "tool-selection",
  //     toolName: "github/list_commits",
  //     rationale: { why: "Need raw commit list before summarization", confidence: 0.95 }
  //   }
  // ]
}
```

### Latency: debrief is off the critical path

The rich LLM-synthesized debrief no longer blocks `run()`. As of v0.12.0 the engine
forks the synthesis call into a background fiber and returns immediately, so
`result.output` is available ~46% sooner on memory-enabled runs (the debrief LLM
call was measured blocking ~48% of perceived latency after the answer was already
produced).

What this means for the two accessors:

```typescript
const result = await agent.run("...");

// Instant: deterministic fallback debrief (signals + structured summary),
// available the moment run() returns. Never blocks.
console.log(result.debrief?.summary);

// Lazy: awaits the forked LLM-synthesized rich debrief. Resolves when the
// background synthesis completes (may already be done on long-lived agents).
const rich = await result.debriefRich?.();
console.log(rich?.summary);
```

- `result.debrief` — the **instant deterministic fallback** (was the LLM-rich
  version pre-0.12.0). Safe to read synchronously.
- `result.debriefRich()` — `Promise<AgentDebrief | undefined>`; awaits the forked
  rich synthesis. Returns `undefined` when no debrief was scheduled (e.g.
  `.withoutMemory()`).
- The synthesis call's own spend is `rich.metrics.synthesisTokens`
  (`{ input, output, total, cost, calls }`, absent when no LLM call ran). It is
  **not** in `result.metadata.tokensUsed` / `llmCalls`, which count the run up
  to its result. See [Token Tracking](/features/cost-tracking/#token-tracking).
- `getLastDebrief()` and chat context return the fallback first, then upgrade to
  the rich debrief once the background fiber resolves.
- `dispose()` joins any pending debrief fibers first, so a short-lived
  `run(); dispose()` script still persists the rich debrief (it pays the cost at
  `dispose()` instead of `run()`). It then waits for the agent's
  background work (the memory flush of a moderate run and, only when a learning
  pipeline layer is provided, the kernel's learning writes), with a time limit; see
  [Resource Management](/reference/builder-api/agent-runtime/#resource-management).

Long-lived agents (gateways, servers) and multi-turn sessions win fully: the
debrief of run *N* finishes during idle time or run *N+1*.

### Persistence

Debriefs are persisted to the memory SQLite DB in the `agent_debriefs` table alongside episodic/semantic/procedural memory. No extra config needed — it uses the same DB path from `.withMemory()`.

---

## Enriched `AgentResult`

`AgentResult` gains optional fields that are backward compatible (existing code reading only `result.output` and `result.success` is unaffected):

<!-- docs-skip-typecheck -->
```typescript
interface AgentResult {
  // Existing — unchanged
  output: string;
  success: boolean;
  taskId: string;
  agentId: string;
  metadata: { duration, cost, tokensUsed, strategyUsed?, stepsCount, confidence? };

  // New optional fields
  format?: "text" | "json" | "markdown" | "csv" | "html";
  terminatedBy?: "final_answer_tool" | "final_answer" | "max_iterations" | "end_turn" | "llm_error" | "abstained" | "guard_stop";
  debrief?: AgentDebrief;                              // Instant deterministic fallback
  debriefRich?: () => Promise<AgentDebrief | undefined>; // Awaits forked LLM synthesis (v0.12.0+)
}
```

`terminatedBy` tells you exactly how the run ended:

| Value | Meaning |
|-------|---------|
| `"final_answer_tool"` | Agent called the `final-answer` meta-tool (preferred) |
| `"final_answer"` | Agent wrote "FINAL ANSWER:" in text (legacy fallback) |
| `"max_iterations"` | Hit the iteration cap, or stopped by a `.withBudget()` token or cost cap (the budget cause is on `result.error` and the `BudgetExhausted` event; see [Cost Tracking](/features/cost-tracking/)) |
| `"end_turn"` | Model stopped naturally without explicit completion |
| `"llm_error"` | The model request or stream failed |
| `"abstained"` | The agent declined because it could not ground an answer |
| `"guard_stop"` | A harness guard (loop, stall, low progress) stopped a failed run before the cap |

Full semantics: [AgentResult and debrief](/reference/builder-api/agent-result/).

---

## agent.chat()

Conversational interaction with the agent. Routes automatically based on intent:

```typescript
// Simple Q&A — uses direct LLM path (fast, no tools)
const reply = await agent.chat("What did you accomplish in the last run?");
console.log(reply.message);
// "In the last run, I fetched 5 commits from the repository and..."
// (Context from result.debrief is injected automatically)

// Tool-capable request — routes through lightweight ReAct loop
const reply2 = await agent.chat("Fetch the latest issues from the GitHub repo");
console.log(reply2.toolsUsed); // ["github/list_issues"]
```

Intent routing heuristic (zero tokens):
- **Direct path**: conversational questions, summaries, status checks
- **Tool path**: requests containing action words: search, fetch, find, get, check, write, create, send, run, execute, calculate, etc.

Override routing manually:

```typescript
await agent.chat("Tell me about the results", { useTools: false }); // force direct
await agent.chat("Get the latest commits", { useTools: true });      // force tool path
```

---

## agent.session()

Multi-turn conversations with persistent history:

```typescript
const session = agent.session();

const r1 = await session.chat("What tools did you use in the last run?");
const r2 = await session.chat("Tell me more about the first one");
// r2 has full context: both turns are included in the LLM's message history

const history = session.history();
// [{ role: "user", content: "...", timestamp: ... }, { role: "assistant", ... }, ...]

await session.end(); // Clears history
```

`session.history()` returns a copy of the message array. History is cleared on `session.end()`.

---

## Setup

```typescript
const agent = await ReactiveAgents.create()
  .withName("my-agent")
  .withProvider("anthropic")
  .withReasoning({ defaultStrategy: "reactive" })
  .withMemory({ tier: "enhanced", dbPath: "./memory-db" })  // Enables debrief
  .withTools({ builtins: true })
  .build();

// Run a task
const result = await agent.run("Summarize the 3 latest PRs in the repo");
console.log(result.terminatedBy);  // "final_answer_tool"
console.log(result.debrief?.summary);

// Ask a follow-up
const reply = await agent.chat("Which PR had the most changes?");
console.log(reply.message); // Uses debrief context

// Multi-turn session
const session = agent.session();
await session.chat("What did the agent find?");
await session.chat("Can you elaborate on the second point?");
await session.end();

await agent.dispose();
```

## What's Next

- [The Process Model](/features/process-model/) — the trust receipt and evidence ledger that AgentDebrief draws on
- [Memory](/guides/memory/) — persistent session storage behind `agent.session()`
- [Chat & Sessions](/cookbook/chat-and-sessions/) — a full runnable multi-turn session example
