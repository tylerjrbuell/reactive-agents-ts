---
type: design-spec
status: draft
created: 2026-12-01
tags: [tools, context, disclosure, token-cost, dx, cortex, ablation]
---

# Tool schema allocator: one budget for the `tools:` array, on every tier

**Evidence:** [[../../Research/Harness-Reports/2026-12-01-context-economy-system-map]] (design D1), [[../../Research/Harness-Reports/2026-12-01-context-starvation-ablation]] (OPT-IN, +26% / +31.5% tokens), [[../../Experiments/2026-12-01-tool-context-spikes]].
**Owner direction (2026-12-01):** analyse the system as a whole instead of patching one lever; "shoot for the best DX for this and allow control to the user"; update Cortex where needed.

## Problem

Tool schemas are 78-96% of every turn's input; 77-92% of those tokens describe tools the run never calls. No mechanism owns the total. Six window-relative constants size parts of one request in two units; the schema budget applies only in `index` mode; each tier picks a different disclosure mode by default (`index` / `hybrid` / `discover`); description stripping is per tier, not per tool; compaction subtracts kernel schema JSON (I5, fixed separately). Each recent fix moved one of these levers and broke another.

## Design

One pure function in `packages/reasoning` owns the size of the `tools:` array each turn. Input: the permitted tool set, the run's need signals, a token budget `B`. Output: each tool's presentation (`full` | `compact` | `index` | omitted) and the tokens spent, measured in wire tokens with the same `wireSchemaCost` the rest of the kernel uses.

Fill order, highest first:

1. **Pinned, always full:** `required` tools, `focusedTools`, tools the run has called successfully, tools discovered this run (and carried across chat turns), the agent's own `defineTool` tools. These ship even if they exceed `B` (a run never loses a tool it needs to a budget); the overrun is recorded.
2. **Promoted on error:** a tool whose last call failed argument validation ships `full` on the next turn (the validation error already names its parameters).
3. **Ranked rest, compact:** relevance-ranked tools at `compact` detail (descriptions stripped at every depth, types, `required`, enums and constraints kept, because stripped constraints break calls: compactCallConstraints) while they fit in `B`.
3b. **Ranked, compact to full (opt-in, rule 3b):** after the compact fill, walk the tools it shipped in the same relevance order and upgrade each to `full` while `spent - compact + full <= B`; stop at the first that does not fit. `spent` never passes `B` and the overrun is unchanged. Skipped on the `local` tier (like rule 1), and in modes `all` and `disclosed`. Why: the compact profile strips every description, so an MCP tool shipped `description: ""` and bare parameter types while a live Cortex chat on Gemini spent 2,213 of a 4,000-token budget (1,787 unused). The switch is harness `fullToolSchemaFill` (`false` | `"adaptive"`, env `RA_FULL_TOOL_SCHEMA_FILL=adaptive`), **off by default pending a lift-bar run** (`packages/benchmarks/src/gate`): whether prose helps non-local tiers is unmeasured, the 2026-11-10 `compactCallConstraints` ablation showed that stripping value constraints breaks calls and that compact saves real tokens, and the compact profile stays. It changes the model-visible surface, so it does not ship on by default without that run. **The frozen H3 suite cannot run it (spike, 2026-12-04):** 0 of 144 stored release-arm traces (4 tiers x 36) have a `ranked` allocation entry; every entry is `pinned`, because H3 tasks use built-in tools and no MCP server, so rule 3b is inert there and an H3 A/B would be an A/A. The lift-bar run needs a task set whose tools come from an MCP server with prose in its descriptions and a budget with room to spare (for example the docs MCP tools: `search_docs`, `get_doc`), on non-local tiers.
4. **Everything else:** one index line each (name and a one-line purpose). Calling an indexed tool by name promotes it to `full` next turn (existing index promotion).

Withheld turns (answer turns) ship 0, as today. Compaction and the context-attribution trace event read the allocator's spent tokens.

**Local-tier nuance (measured):** on qwen3:4b the needed tools themselves are most of the cost (`create-pages` is 3.3K tokens at full). Pinned tools on a `local` tier ship `compact` unless rule 2 promotes them. This is the only tier-dependent rule, and it is a property of the allocator, not a separate mode.

## Public API (DX)

```ts
.withTools({
  disclosure: "auto",   // default. "all" | "discover" | "index" (deprecated alias of "auto")
  schemaBudget: 4000,   // tokens for the tools array per turn; default 4000; ignored by "all"
  focusedTools: ["notion/create-pages"], // existing option: these always ship full
})
```

| `disclosure` | Behavior | When to pick it |
|---|---|---|
| `"auto"` (default, every tier) | The allocator above | Almost always |
| `"all"` | Every permitted tool at full schema, no budget | Small tool sets, or debugging what the model sees; the caller pays for every token |
| `"discover"` | No domain schemas until the model calls `discover-tools`; discovered tools then follow the allocator | Very large catalogs on strong models; costs one extra turn |
| `"index"` | Accepted, maps to `"auto"`, one deprecation notice per process | Existing code keeps working |

Rules:

- **Guessable:** one knob for cost (`schemaBudget`), one for presentation (`disclosure`), and the existing `focusedTools` for "always show this one". No per-tier settings for users to learn.
- **Validation:** `schemaBudget` must be an integer >= 500 tokens, else `ToolsOptionError` with the accepted range. Unknown `disclosure` values keep the existing error. `TOOLS_OPTION_SUGGESTIONS` gains `toolBudget`/`schemaTokens` -> `schemaBudget` (note: `toolBudget` currently suggests `maxCallsPerTool`; keep that mapping and add only `schemaTokens`, `schemaBudgetTokens`).
- **Permission unchanged:** disclosure decides presentation only; it never widens or narrows what may run (tool-disclosure.ts law).
- **Precedence unchanged:** `.withTools` > deprecated `withHarness({ lazyDisclosure, toolDiscovery, toolIndex })` / `RA_*` env flags > `contextProfile.toolDisclosureMode` > default. The default is now `"auto"` on every tier instead of a per-tier mode. `contextProfile` may still set `toolDisclosureMode` and gains `toolSchemaBudget`.
- **Observable:** `run-started.config.disclosure` records `{ mode, source, schemaBudget }`. Each turn's `tool-surface-resolved` records per-tool presentation (`full`/`compact`/`index`) and why (pinned, promoted, ranked, budget), plus tokens spent and any overrun. The context-attribution event (in progress, harness-warden) carries the same spent total.

## Levers removed

- `TOOL_SCHEMA_SHARE` (25% of window) and its index-mode-only gate.
- The per-tier `toolDisclosureMode` defaults and the internal `hybrid` mode.
- `toolSchemaDetail`'s wire role (detail becomes per tool, by need).
- `discover-tools` registration in hybrid mode (the index covers it; it stays in `"discover"`).
- The separate `indexBudget` remainder.
- Compaction's own schema estimate (reads the allocator's spend).

Net: about 5 levers removed, 1 added (`schemaBudget`).

## Cortex

Cortex renders and wires; behavior lives in the framework (cortex-fixes-are-builder-features).

- **Builder panel, Tools section** (`ToolDisclosureField.svelte`): options become Auto (default, shown first, no more "Tier default"), All, Discover. Add a "Schema budget (tokens)" number field mapped to `rawConfig.tools.schemaBudget`, empty = framework default, with the same validation range. `disclosureSummary` / `disclosureLabel` text updated in `chat-quickbar.ts` / `chat-composer-bar.ts`.
- **Chat `/tools` picker and Config popover:** same choices and budget control, sharing `DISCLOSURE_CHOICES` / `disclosurePatch` (keep the single source).
- **Config path:** `buildCortexAgent` passes `tools.schemaBudget` through; saved configs with `disclosure: "index"` load as Auto without error.
- **Run view (`RunVitals.svelte`) and the LLM-call inspector:** show tools spent / budget per turn and the per-tool presentation from `tool-surface-resolved`; flag overruns.
- **Export parity:** the exported builder code emits `schemaBudget` when set.

## Docs

docs-warden: the tools reference (`withTools` options), the disclosure guide (rewrite around Auto/All/Discover and the budget), the context-and-continuity and mcp-tool-integration consumer skills, and a migration note (frontier and large tiers move from `discover` to `auto`; `"index"` is an alias).

## Verification

1. Zero-token: the allocator is a pure function; pins cover each fill rule, the budget overrun record, local-tier compact pinning, error promotion, `"all"` ignoring the budget, `"index"` aliasing, and precedence. Re-run the system map's counterfactual against the implementation (predicted: gpt-4o-mini -75% `think` input at B=4K; qwen3:4b about -3%).
2. Live A/B (ablation-warden): off = HEAD before the allocator, on = the allocator commit, B=4K. Tiers: gpt-4o-mini, qwen3:4b, and a Claude tier (needs credit) or another frontier tier. Tasks: the 3 csf tasks plus 3 small-surface H3 tasks. k=10 (about 360 runs). Real cached-token accounting from the new trace fields.
3. Coded gate decides the default. **If it does not pass:** ship `"auto"` as an opt-in value, restore the per-tier defaults, and keep `schemaBudget` (it still fixes the unit and index-only gaps).

## Risks

- Ranker recall@8 is 0.65 at best: a needed tool outside the pinned set depends on index promotion (one extra turn).
- Compact schemas on mid and frontier models are untested; the A/B's frontier tier answers this.
- Eager named-family disclosure was rejected before (grok-4 -30pp): the allocator never front-loads families; it pins only by evidence.
- Changing the frontier default from `discover` is the largest behavior change; the fallback above bounds it.

## Work order

1. kernel-warden: the allocator in `packages/reasoning` (one function; delete the listed levers; `tool-surface-resolved` fields), with pins.
2. runtime-warden: `schemaBudget` and `"auto"` in `withTools`, validation, suggestions, precedence and `run-started` record; runtime pins. Lands with step 1 as one commit if the types require it.
3. cortex-warden: the Cortex changes above, browser-verified.
4. docs-warden: docs and skills; changeset (minor: reasoning, runtime, cortex).
5. ablation-warden: the A/B; the gate decides default-on.
