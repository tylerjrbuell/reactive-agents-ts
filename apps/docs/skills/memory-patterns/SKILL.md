---
name: memory-patterns
description: Configure the 4-layer memory system with SQLite/FTS5/vec storage for persistent agent knowledge that survives sessions.
compatibility: Reactive Agents TypeScript projects using @reactive-agents/*
metadata:
  author: reactive-agents
  version: "2.0"
  tier: "capability"
---

# Memory Patterns

## Agent objective

Produce a builder with the right memory tier, database path, and tool configuration so the agent retains and retrieves knowledge correctly across interactions and sessions.

## When to load this skill

- Agent needs to remember facts across multiple `agent.run()` calls
- Agent accumulates knowledge over time (research, learning, preference tracking)
- Building a conversational agent with multi-turn context
- Agent must search memory or documents (`find`), or re-read large tool results within a run (`recall`)

## Implementation baseline

```ts
// Standard (default tier: FTS5 keyword search, no embedding provider needed)
// A bare .withMemory() persists to ~/.reactive-agents/memory/<agentId>/memory.db
// (SQLite ":memory:" only under the test provider / NODE_ENV=test)
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withReasoning({ defaultStrategy: "adaptive" })
  .withTools({ allowedTools: ["checkpoint", "recall"] })
  .withMemory()
  .build();

// Enhanced (FTS5 + vector search; needs an embedding provider and sqlite-vec), custom path
const agent = await ReactiveAgents.create()
  .withProvider("anthropic")
  .withReasoning({ defaultStrategy: "adaptive" })
  .withTools({ allowedTools: ["checkpoint", "recall", "find"] })
  .withMemory({ tier: "enhanced", dbPath: "./agent-memory.db" })
  .build();
```

## 4-layer memory architecture

All four layers exist in both tiers; the tier only picks the retrieval method (`"standard"` = FTS5 keyword search, `"enhanced"` = FTS5 + vector similarity). Full guide: https://docs.reactiveagents.dev/guides/memory/.

| Layer | Purpose | Storage |
|-------|---------|---------|
| **Working** | Current task context, active reasoning | In-memory |
| **Semantic** | Factual knowledge, SQLite + FTS5 full-text | SQLite |
| **Episodic** | Past interactions, timestamped experience log | SQLite |
| **Procedural** | Learned behaviors, skill patterns | SQLite |

## Key patterns

### Memory tiers

```ts
// Standard (default) — FTS5 keyword search, SQLite persistence
.withMemory()
.withMemory({ tier: "standard" })

// Enhanced — FTS5 + vector search, custom database path
.withMemory({ tier: "enhanced" })
.withMemory({ tier: "enhanced", dbPath: "./data/agent.db" })
.withMemory({ tier: "enhanced", dbPath: "./data/agent.db", capacity: 24 })
// capacity: working memory slots (default 7)
```

### Memory tools

```ts
// find — searches documents, semantic memory and (if enabled) the web
// recall — the run's scratchpad: write, read and search entries, including stored large tool results. Not long-term memory.
// checkpoint — save a finding that must survive context compaction in this run
.withTools({ allowedTools: ["recall", "find", "checkpoint"] })

// In system prompt: guide the agent to use memory tools
.withSystemPrompt(`
  Before answering questions about past work, use find with scope "memory".
  Checkpoint key findings during long tasks.
`)
```

### Combining memory with RAG documents

```ts
.withDocuments([
  { source: "docs-1", content: "Product documentation..." },   // DocumentSpec: { source, content?, format?, chunkStrategy?, maxChunkSize? }
  { source: "policy-1", content: "Company policy..." },        // omit `content` to read `source` as a file path
])
.withMemory({ tier: "enhanced", dbPath: "./agent.db" })
.withTools({ allowedTools: ["find", "recall", "checkpoint"] })
// find: searches over .withDocuments() content (rag-search was removed in v0.10.0 — use find)
// find also searches semantic memory if memory is enabled
// recall: reads and searches this run's scratchpad only
```

### Multi-agent memory isolation

```ts
// Give each agent a separate DB to prevent cross-contamination
const researchAgent = await ReactiveAgents.create()
  .withMemory({ tier: "enhanced", dbPath: "./memory/researcher.db" })
  .build();

const writerAgent = await ReactiveAgents.create()
  .withMemory({ tier: "enhanced", dbPath: "./memory/writer.db" })
  .build();
```

### Inspecting and editing stored memory

```ts
// Each semantic/procedural entry carries the taskId/runId of the run that wrote it.
const result = await agent.run("Summarize the deploy runbook");
const hits = await agent.memory().search("deploy", { taskId: String(result.taskId) });
await agent.memory().semantic.update(hits[0]!.id, { content: "corrected fact" });
await agent.memory().semantic.delete(hits[0]!.id);
const workflows = await agent.memory().procedural.list();
const log = await agent.memory().episodic.list({ limit: 20 });
```

## Builder API reference

| Method | Key params | Notes |
|--------|-----------|-------|
| `.withMemory(opts?)` | `{ tier?: "standard"\|"enhanced", dbPath?, capacity?, maxEntries?, evictionPolicy?, retainDays?, importanceThreshold? }` | No args = `"standard"`; bare `"1"`/`"2"` strings are deprecated, the `"standard"`/`"enhanced"` strings are not accepted as positional args |
| `.withDocuments(docs)` | `DocumentSpec[]` | RAG context — pairs with `find` tool |
| `.withExperienceLearning()` | — | Injects prior-run experience tips from episodic memory |
| `agent.memory()` | — | `search`, `semantic.*`, `procedural.*`, `episodic.list`; rejects `MemoryNotEnabledError` without `.withMemory()` |

## Pitfalls

- `.withMemory("1")` and `.withMemory("2")` are **deprecated** (they log a warning) — pass `{ tier: "standard" }` or `{ tier: "enhanced" }`
- `"enhanced"` without `dbPath` uses a default path — always set `dbPath` explicitly in multi-agent environments to prevent collisions
- `recall` does not search long-term memory; it is per run and needs no `.withMemory()`
- `find` routes across multiple sources: `scope: "documents"` needs `.withDocuments()`, `scope: "memory"` needs `.withMemory()`, `scope: "web"` needs web-search enabled, `scope: "auto"` (default) tries documents first, falls back to web
- SQLite requires a writable filesystem path — check permissions before deployment
- `capacity` too low causes premature eviction of working memory; keep at 12–24 for long tasks
- `.withExperienceLearning()` requires `.withMemory()` (either tier) — without a memory layer, no experience is persisted to inject
