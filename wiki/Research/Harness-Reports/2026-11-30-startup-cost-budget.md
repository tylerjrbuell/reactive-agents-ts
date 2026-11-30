---
type: report
status: active
created: 2026-11-30
tags: [performance, startup, runtime, v0.20, budget]
---

# Startup cost budget: minimal agent cold start (2026-11-30)

v0.20 milestone item 3 (`wiki/Planning/Implementation-Plans/2026-11-30-v0.20-milestone-release.md`).
Agents-as-processes (process contract, `rax serve`, a future `rax build`) pay cold start once per
process. This report measures it, records the wins that landed, and names the costs that remain.

## Method

- Probe: `packages/runtime/tests/fixtures/startup-probe.mjs`. It imports the built facade
  (`packages/reactive-agents/dist/index.js`), builds `withProvider("test")` with a one-step
  scenario, subscribes to events, runs once and disposes. Times are milliseconds from process
  start. `firstEvent` includes process boot, the import, the build and the run up to the first event.
- Peak RSS is `VmHWM` from `/proc/self/status`. Do not use `process.resourceUsage().maxRSS` in a
  child process on Linux: `ru_maxrss` survives fork and exec. A probe spawned from a 388 MB
  `bun test` runner reported 388 MB under both runtimes.
- Bun resolution: inside the repo, Bun applies the root tsconfig `paths` to files in `dist` too, so
  `@reactive-agents/*` resolves to `src`. The probe runs with `--tsconfig-override=<empty tsconfig>`
  so Bun loads `dist` the way an npm consumer does. Node resolves package exports (`dist`) natively.
- Runtimes: Bun 1.3.x, Node 24.14.1. 5 fresh processes per cell, median. Machine under heavy
  memory pressure (swap 99% full), so absolute numbers are pessimistic. The before/after deltas
  come from the same machine in the same session.

## Before / after (medians, n=5)

| Runtime | State | import (ms) | build (ms) | first event (ms) | run (ms) | peak RSS (MB) |
|---|---|---|---|---|---|---|
| Bun | before | 425 | 27 | 505 | 149 | 294 |
| Bun | after | 316 | 27 | 371 | 132 | 268 |
| Node | before | 565 | 31 | 623 | 126 | 286 |
| Node | after | 455 | 28 | 519 | 135 | 248 |

Import is the cost. Build (~30 ms) and the first event after build (~20-35 ms) are small.

Delta: import -109 ms (Bun) and -110 ms (Node); first event -134 ms (Bun) and -104 ms (Node);
peak RSS -26 MB (Bun) and -38 MB (Node). Node loads 842 modules after the change, down from 1,011.

## Wins landed (packages/runtime only, no behaviour change)

1. `agent/serve-facade.ts`: `@reactive-agents/mcp-server` and
   `@modelcontextprotocol/sdk/server/stdio.js` load inside `serveMcpFacade` on first use. They
   were static imports, so every agent loaded the MCP server SDK, jose and part of zod.
2. `builder/withers/model-reliability.ts`: `.withOpenInference()` wraps `OpenInferenceTracerLayer`
   in `Layer.unwrapEffect(Effect.promise(() => import('@reactive-agents/observe')))`. The OTel
   trace-node SDK loads when the runtime builds that layer. Seam pin
   `tests/open-inference-seam.test.ts` still passes.
3. `builder.ts:161` had an unused value import of `OpenInferenceTracerLayer`. The root tsconfig sets
   `verbatimModuleSyntax`, so the build kept the import and loaded `@reactive-agents/observe` for
   every agent. It is now `import type` (erased). Deleting the line would shrink the LOC-pinned
   shell, and that needs a ledger edit in `scripts/check-file-size.sh` (left to the parent).

## Budget test

`packages/runtime/tests/startup-budget.test.ts`:

- **Ceilings.** For each of Bun and Node, the test takes the median of 3 probe processes and
  asserts time to first event < measured x 1.5 x `REPO_BUDGET_FACTOR`, and peak RSS < measured
  x 1.4. RSS does not scale with the factor, because memory does not depend on machine speed.
  With factor 1 the limits are: Bun 556 ms / 375 MB; Node 778 ms / 347 MB. CI sets factor 3.
  The test skips when the facade `dist` is missing.
- **Lazy-load pin.** The ceilings would not catch a revert of these wins: the before-state Bun run
  measured 505 ms, inside the 556 ms limit. A second test therefore scans `packages/runtime/src`
  and fails on any module-scope value import of `@reactive-agents/mcp-server`,
  `@modelcontextprotocol/sdk/*` or `@reactive-agents/observe`.
- **RED on cut.** Limits set below the measured values (Bun 200 ms x 1.5, Node RSS 150 MB x 1.4)
  failed with:
  `bun: import 357 ms, build 31 ms, first event 416 ms, peak RSS 265 MB; limit 300 ms` and
  `node: import 486 ms, build 28 ms, first event 551 ms, peak RSS 245 MB; limit 210 MB`.
  Restoring `builder.ts` to a value import made the pin fail with
  `+ "builder.ts: @reactive-agents/observe"`. Both mutations were reverted.

## Biggest remaining costs (outside packages/runtime; Node marginal import, ms)

| Cost | ms | Owner | Cheapest fix |
|---|---|---|---|
| `effect` barrel (`import ... from "effect"`) loads `FastCheck`/`Arbitrary`, which loads `fast-check` (223 files) and `pure-rand` | ~50 of ~165 | cross-cutting (every package) | Subpath imports (`effect/Effect`, ...) in hot packages. The upstream barrel is out of our hands. |
| `@reactive-agents/tools` statically imports the MCP **client** SDK (6 subpaths) plus zod | ~85 | tools-warden | Dynamic import in the MCP client connect path, so agents without `.withMCP()` skip it. |
| `@reactive-agents/observability` statically imports 5 `@opentelemetry/*` SDK/exporter packages plus `boxen`/`chalk` | ~100 | observability owner | Load the OTLP exporters when telemetry export is configured. Load boxen/chalk in the console renderer. |
| `reactive-agents` facade re-exports `eval`, `a2a`, `interaction` and others as values | small (<10 each) | runtime (facade) | Not worth subpath-only exports now. |
| Provider SDKs (`@anthropic-ai/sdk`, `openai`, `@google/genai`) | 0 | llm-provider | Already lazy. Not loaded for the test provider. |
| `bun:sqlite` / `node:sqlite` | not in the import graph of a no-memory agent | memory | none |

Taken together, the tools MCP client and the observability OTel exporters are another ~185 ms
(about a third of the remaining Node import), owned outside this package.

## Housekeeping finding

`packages/runtime/dist` holds 59 MB, mostly stale `hooks-*.d.ts` chunks (~0.5 MB each, dated Nov
5 onward). tsup does not clean them. They do not affect runtime cost, but they bloat local disk.
Check whether `npm pack` ships them: `files: ["dist"]` would include them unless the publish job
builds clean.
