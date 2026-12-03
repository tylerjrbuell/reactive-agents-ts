---
type: audit
status: count-only
created: 2026-12-03
tags: [audit, typecheck, tests, tooling, v0.20.1, debt]
---

# Test typecheck gap: error count for 19 public packages

**Question:** how many TypeScript errors sit in the `tests/` directories of the 19 public packages whose `typecheck` script covers `src` only? The release session needs a number per package to decide what to fix before the 0.20.1 tag.

**Answer:** 771 errors in 12 packages; 7 packages are clean. All 771 are in test files; none came from `src`. Nothing was fixed and no package file was changed. Register entry: `D-2026-12-03-TEST-TYPECHECK` in `wiki/Architecture/DEBT-REGISTER.md`.

## Decision rule (set before measuring)

Only errors whose file is under `packages/<pkg>/tests/` count.

| Errors in `tests/` | Bucket | Proposed handling |
|---|---|---|
| 0 | clean | Add the tests pass to the `typecheck` script now (no fix needed) |
| 1 to 10 | handful | Candidate to fix before the 0.20.1 tag |
| 11 to 50 | one mission | After the tag, one mission per package |
| over 50 | planned | After the tag, planned work |

## Gap confirmed

All 19 packages have `"typecheck": "tsc --noEmit"` and a `tsconfig.json` with `include: ["src/**/*"]`. Seventeen also list `tests/**/*` in `exclude`; `reactive-agents` and `ui-core` do not, but their `include` still leaves tests out. No package was "covered".

Every one of the 19 already has a `tests/tsconfig.json` (extends the package config, includes `../src/**/*` and `./**/*`, `noEmit`). No `typecheck` script calls it. So no hand-made config was needed, and the fix for the gap is one script change per package, the same shape `react`, `svelte`, `vue`, `docs-mcp` and `mcp-server` already use: `tsc --noEmit && tsc --noEmit -p tests/tsconfig.json`.

## Counts

Command per package, run from the repo root (TypeScript 6.0.3), one package at a time:

```bash
bunx tsc --noEmit -p packages/<pkg>/tests/tsconfig.json
```

The measured runs added `--pretty false --listFiles` to get one line per error and the file list; these flags do not change the count.

| Package | Test files checked | Errors in `tests/` | Errors from `src` | Files with errors | Top error codes | Bucket |
|---|---:|---:|---:|---:|---|---|
| a2a | 10 | 0 | 0 | 0 | none | clean |
| channels | 38 | 15 | 0 | 11 | TS2322 x6, TS2345 x4, TS2339 x3 | one mission |
| core | 48 | 11 | 0 | 10 | TS2769 x7, TS2353 x2, TS2339 x1 | one mission |
| create-reactive-agent | 7 | 0 | 0 | 0 | none | clean |
| diagnose | 11 | 0 | 0 | 0 | none | clean |
| eval | 15 | 5 | 0 | 1 | TS2741 x4, TS2322 x1 | handful |
| gateway | 26 | 50 | 0 | 11 | TS2739 x25, TS2345 x14, TS2741 x4 | one mission |
| health | 1 | 0 | 0 | 0 | none | clean |
| interaction | 11 | 0 | 0 | 0 | none | clean |
| judgment | 12 | 33 | 0 | 5 | TS2345 x16, TS2532 x7, TS2322 x6 | one mission |
| llm-provider | 121 | 103 | 0 | 48 | TS2345 x37, TS2322 x26, TS18046 x19 | planned |
| memory | 30 | 25 | 0 | 9 | TS2769 x13, TS2554 x8, TS2339 x2 | one mission |
| reactive-agents | 3 | 3 | 0 | 1 | TS2345 x2, TS2353 x1 | handful |
| reasoning | 503 | 469 | 0 | 170 | TS2345 x113, TS2322 x97, TS2741 x66 | planned |
| runtime-shim | 11 | 0 | 0 | 0 | none | clean |
| testing | 9 | 0 | 0 | 0 | none | clean |
| tools | 188 | 32 | 0 | 18 | TS2769 x7, TS2352 x7, TS7022 x5 | one mission |
| trace | 46 | 7 | 0 | 5 | TS2769 x4, TS2353 x1, TS2352 x1 | handful |
| ui-core | 72 | 18 | 0 | 7 | TS2741 x7, TS2769 x3, TS2345 x3 | one mission |
| **Total** | **1162** | **771** | **0** | **296** | | |

Bucket totals: 7 clean; 3 handful (15 errors); 7 one mission (184 errors); 2 planned (572 errors).

Code meanings: TS2345 argument type mismatch; TS2322 assignment type mismatch; TS2741 and TS2739 required property missing from an object literal; TS2769 no overload matches; TS2353 unknown property in an object literal; TS2352 unsafe cast; TS2339 property does not exist; TS2532 and TS18048 possibly undefined; TS18046 value of type `unknown`; TS2554 wrong argument count; TS7022 and TS7023 implicit `any`.

## Sample sites

| Package | Site | Message (first line) |
|---|---|---|
| channels | `tests/combinators.test.ts:13` | TS2345: Argument of type 'Effect<A, E, TestClock>' is not assignable to parameter of type 'Effect<A, E, never>'. |
| channels | `tests/conformance/conformance-cases.ts:149` | TS2769: No overload matches this call. |
| core | `tests/channel-router-events.test.ts:62` | TS2769: No overload matches this call. |
| core | `tests/contracts/deliverable.test.ts:89` | TS18048: 'd.synthesisCall' is possibly 'undefined'. |
| eval | `tests/judgment-dimensions.test.ts:13` | TS2741: Property 'listModels' is missing in type '{ ask: ... }'. |
| eval | `tests/judgment-dimensions.test.ts:98` | TS2322: Type '() => Effect.Effect<JudgmentAnswers<...>, never, never>' is not assignable to type '<Q extends QuestionSpecs>(input: ...) => ...'. |
| gateway | `tests/integration/gateway-integration.test.ts:26` | TS2741: Property 'maxConsecutiveSkips' is missing in type '{ intervalMs: number; policy: "adaptive"; }'. |
| gateway | `tests/ingress/ingress-server.test.ts:204` | TS2322: Type 'number \| undefined' is not assignable to type 'number'. |
| judgment | `tests/capabilities.test.ts:135` | TS2345: Argument of type 'Effect<JudgmentError, JudgmentAnswers<...>, never>' is not assignable to parameter of type 'Effect<JudgmentError, never, never>'. |
| judgment | `tests/llm-backend.test.ts:102` | TS2322: Type 'Effect<never, LLMRateLimitError, never>' is not assignable to type 'Effect<A, never, never>'. |
| llm-provider | `tests/adapter.test.ts:388` | TS2741: Property 'toolCallDialect' is missing in type '{ modelId: string; calibratedAt: string; ... }'. |
| llm-provider | `tests/litellm-thinking-parity.test.ts:309` | TS18046: 'error' is of type 'unknown'. |
| memory | `tests/debrief-store.test.ts:20` | TS2741: Property 'rationale' is missing in type '{ outcome: string; summary: string; ... }'. |
| memory | `tests/m10-memory-system.test.ts:317` | TS2554: Expected 1 arguments, but got 2. |
| reactive-agents | `tests/umbrella-integration.test.ts:351` | TS2353: Object literal may only specify known properties, and 'errorThreshold' does not exist in type '{ providers?: string[] \| undefined; }'. |
| reactive-agents | `tests/umbrella-integration.test.ts:493` | TS2345: Argument of type '{ verdict: "tool-grounded"; method: "heuristic"; ... }' is not assignable. |
| reasoning | `tests/assembly/compact-history-wire-units.test.ts:102` | TS2739: Type '{ taskId: string; strategy: string; kernelType: string; ... }' is missing properties. |
| reasoning | `tests/assembly/compaction.test.ts:153` | TS2345: Argument of type 'string' is not assignable to parameter of type 'string & ({ readonly type: "text"; ... })'. |
| tools | `tests/builtin-description-truth.test.ts:268` | TS2352: Conversion of type '() => Promise<Response>' to type 'typeof fetch' may be a mistake. |
| tools | `tests/builtin-handlers.test.ts:37` | TS2314: Generic type 'Server<WebSocketData>' requires 1 type argument(s). |
| trace | `tests/cause-abort-budget-loops.test.ts:149` | TS2769: No overload matches this call. |
| trace | `tests/cause-ungrounded-success.test.ts:56` | TS2353: Object literal may only specify known properties, and 'runId' does not exist in type 'Pick<CauseAnalysis, "cause" \| "subCause">'. |
| ui-core | `tests/checklist-state.test.ts:55` | TS2352: Conversion of type '{ _tag: string; toolName: string; callId: string; }' to type 'TurnTraceState' may be a mistake. |
| ui-core | `tests/connect.test.ts:42` | TS2741: Property 'preconnect' is missing in type '() => Promise<Response>' but required in type 'typeof fetch'. |

Paths are relative to `packages/<pkg>/`.

Where the errors concentrate: gateway has 20 of its 50 in `tests/schedule/registry.test.ts`; tools has 8 of 32 in `tests/mcp/oauth/revocation-binding.test.ts`; llm-provider has 16 of 103 in `tests/openai-tools.test.ts`; eval and reactive-agents each have all errors in one file. Reasoning is spread over 170 files (largest: `tests/kernel/m13-guards-full.test.ts`, 19).

## Method and limits

Each count comes from the package's own existing `tests/tsconfig.json`, so the compiler options are the package's own strict options plus tests; no hand-made config was used and overcounting from a looser config does not apply (zero errors came from `src` in any package). Limits: (1) cross-package types resolve through each dependency's built `dist` (the package configs set `paths: {}`), so a count is true for the `dist` present in the main checkout on 2026-12-03 at commit `cb79b63d3`; a spot check of eight packages (core, llm-provider, reasoning, judgment, tools, memory, runtime, gateway) found no `src` file newer than `dist/index.d.ts`, and no run reported an unresolved module (TS2307, TS7016, TS2688: zero). (2) An error count is not a count of fixes: one stale fixture type can raise many errors (gateway's 25 TS2739 look like this), and one fix can expose errors the compiler had not reached. (3) The errors were counted, not classified: many read as test fixtures left behind by a type change in `src` (missing required properties), which may mean the test no longer exercises the current shape; that was not checked. (4) Tests were not run.

## What this does not decide

Whether to fix before the tag is the release session's call. The data supports: wire the tests pass into `typecheck` for the 7 clean packages at once (it costs nothing and stops new errors); the 3 handful packages are 15 errors in 7 files.
