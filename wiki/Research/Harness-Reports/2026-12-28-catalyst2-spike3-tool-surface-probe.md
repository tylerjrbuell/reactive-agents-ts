---
type: research
status: complete
created: 2026-12-28
tags:
  - harness-report
  - catalyst-2
  - spike-3
  - tool-surface
  - lean-turn-0
  - mcp-schemas
  - ollama
  - predict-num-ctx
  - keep-alive
---

# Catalyst 2.0 Spike 3 (Part A) — Tool Surface, Lossless MCP Schemas & Ollama `predictNumCtx` / `keep_alive` Probe

**Date:** 2026-12-28  
**Probe Timestamp:** `2026-12-29T01:32:43.582Z`  
**Scope:** Serial paired empirical probe on 3 local Ollama tiers (`qwen3:4b`, `cogito:8b`, `qwen3:14b`):
1. **Ollama `predictNumCtx` / `keep_alive` micro-benchmark:** 6 cells (3 tiers × 2 configs: `num_ctx=32768 / keep_alive=5m` vs `num_ctx=8192 / keep_alive=15m`).
2. **Full ReactiveAgents paired arms:** 12 runs (3 tiers × 2 arms × 2 tasks: `mcp-notion` and `file-read`) comparing **Baseline** (13 visible tools, default `num_ctx=32768`) vs **Lean Turn-0 + Lossless MCP Schemas + `predictNumCtx` / `keep_alive`** (5 visible tools, `num_ctx=8192`, `keep_alive=15m`).  
**Source Data:** `/home/tylerbuell/.config/orca/chat-scratch/b02fd238968ed987f97ccf8e7ba10dc1/spike3-probe-results.json`  
**Billed Frontier USD:** `$0.00` (local Ollama only)  
**Upstream Authority:** `wiki/Architecture/Specs/09-UNIFIED-PROGRAM.md` §2 (Catalyst 2.0 Master Build & Deletion Plan — Bet 2: Lean Turn-0 + Lossless MCP Schemas & Ollama Context Sizing)

---

## 1. Decision Rule & Experimental Design

### Decision Rule (Stated Before Measuring)

Under `09-UNIFIED-PROGRAM.md` §2 and the Catalyst 2.0 lift/non-inferiority bar, the Spike 3 Lean Tool Surface + Lossless MCP Schema + Ollama `predictNumCtx`/`keep_alive` bundle is evaluated serially against Baseline on identical local Ollama models and tasks with three explicit promotion gates:

- **PROMOTE (Default-On Candidate for Wave C):** Passes on `≥ 2` of 3 local tiers with:
  1. Turn-0 prompt tokens reduced by `≥ 40%` (toward the `< 2K` Pi-lean target),
  2. Solve rate non-inferior (`≥ 0pp` regression) and first-try valid target tool/MCP call rate strictly improved (`≥ +15pp`),
  3. Zero regression in empty-arg `{}` tool calls (`0%`) and `tool-gate:block` hits (`0`),
  4. Material latency (`TTFT` / `SpS`) and token (`BTpS`) reduction with zero accuracy regression on `qwen3:14b`.
- **CHANGE (Iterate Before Default-On):** Improves Turn-0 tokens or TTFT on some tiers, but introduces empty-arg `{}` calls, schema validation failures, `tool-gate:block` hits, or solve-rate regressions on any tier.
- **KEEP (Retain Baseline / Opt-In Only):** Net-neutral or regresses solve rate, BTpS, or SpS across `≥ 2` tiers.

### Experimental Design

- **Execution Order:** Strictly serial (one model loaded in Ollama at a time) to prevent VRAM thrashing and measure true cold-load vs warm-cache latency.
- **Models Tested (3 local Ollama tiers):** `qwen3:4b` (small thinking), `cogito:8b` (mid tool-use), `qwen3:14b` (large thinking).
- **Part 1 — Ollama `predictNumCtx` / `keep_alive` Micro-Benchmark:** Direct Ollama `/api/chat` cold + warm probes comparing Baseline (`num_ctx: 32768`, `keep_alive: "5m"`, Baseline prompt ~1.8K tok) vs Lean (`num_ctx: 8192`, `keep_alive: "15m"`, Lean prompt ~0.65K tok).
- **Part 2 — Full ReactiveAgents Paired Arms:** Two representative tool-calling tasks per model and arm:
  - `mcp-notion`: Nested-schema MCP tool invocation (`notion/notion-create-pages`), testing lossless MCP schema fidelity on Turn 0.
  - `file-read`: Local filesystem capability tool invocation (`file-read`), testing Turn-0 tool selection without meta-tool distraction.
- **Arms:**
  - **Baseline:** Default tool surface (`13` visible tools including meta-tools such as `recall`), default Ollama `num_ctx: 32768`, `keep_alive: "5m"`.
  - **Lean:** Lean Turn-0 tool surface (`5` visible tools) + lossless MCP JSON schemas + `predictNumCtx` (`8192`) + `keep_alive: "15m"`.

---

## 2. Trace Hygiene Receipt

| Check | Count / Detail |
|---|---|
| `~/.reactive-agents/traces/` count **before** probe | `5841` |
| `~/.reactive-agents/traces/` count **after** probe + cleanup | `5841` |
| **Leaked probe traces remaining** | **`0` (`5841 → 5841`)** |
| Configured probe isolation env | `REACTIVE_AGENTS_HOME=/tmp/rax-spike3-probe-216275` |

**Infrastructure Finding (`REACTIVE_AGENTS_TRACE_DIR` vs `REACTIVE_AGENTS_HOME`):**  
The probe harness set `REACTIVE_AGENTS_HOME=/tmp/rax-spike3-probe-216275` to isolate artifacts, but `packages/trace/src/paths.ts` currently resolves the trace directory from `REACTIVE_AGENTS_TRACE_DIR` (falling back to `~/.reactive-agents/traces/`) and ignores `REACTIVE_AGENTS_HOME`. As a result, the 12 paired probe runs initially wrote 12 trace files into `~/.reactive-agents/traces/`. All 12 probe traces were forensically identified by timestamp/run metadata and removed immediately after the run, restoring the directory to an exact `5841 → 5841` (`0` leaked traces).

**Follow-up Recommendation:** Update `packages/trace/src/paths.ts` (owned by `harness-warden`) to honor `REACTIVE_AGENTS_HOME` (e.g., `$REACTIVE_AGENTS_HOME/traces`) when `REACTIVE_AGENTS_TRACE_DIR` is unset, so any sandboxed benchmark or test setting `REACTIVE_AGENTS_HOME` gets automatic trace isolation without needing a second env var.

---

## 3. Empirical Results

### 3.1 Ollama `predictNumCtx` & `keep_alive` Micro-Benchmark (`n = 6` cells)

| Model | Config | `num_ctx` | `keep_alive` | Prompt Tok | Δ Prompt Tok | Cold Load (ms) | Cold TTFT (ms) | Δ Cold TTFT | Warm Load (ms) | Warm TTFT (ms) | Δ Warm TTFT | Prompt Eval (ms) |
|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `qwen3:4b` | Baseline | 32,768 | `5m` | 1,821 | — | 1,709 | 1,974 | — | 1 | 11 | — | 6 |
| `qwen3:4b` | Lean + `predictNumCtx` | 8,192 | `15m` | 664 | **-63.5%** | 1,691 | 1,924 | -2.5% | 1 | 10 | -9.1% | 6 |
| `cogito:8b` | Baseline | 32,768 | `5m` | 1,758 | — | 4,131 | 5,219 | — | 7 | 584 | — | 11 |
| `cogito:8b` | Lean + `predictNumCtx` | 8,192 | `15m` | 603 | **-65.7%** | 2,863 | 3,785 | **-27.5%** | 1 | 557 | -4.6% | 9 |
| `qwen3:14b` | Baseline | 32,768 | `5m` | 1,827 | — | 11,368 | 13,974 | — | 1 | 3,694 | — | 29 |
| `qwen3:14b` | Lean + `predictNumCtx` | 8,192 | `15m` | 670 | **-63.3%** | 3,717 | 5,403 | **-61.3%** | 2 | 1,021 | **-72.4%** | 16 |

**Micro-benchmark takeaways:**
1. **KV-cache allocation savings scale strongly with parameter count:** Dropping `num_ctx` from `32,768` to `8,192` cut `qwen3:14b` cold load time by **`-67.3%`** (`11,368ms → 3,717ms`), cold TTFT by **`-61.3%`** (`13,974ms → 5,403ms`), and warm TTFT by **`-72.4%`** (`3,694ms → 1,021ms`). On `cogito:8b`, cold load dropped **`-30.7%`** (`4,131ms → 2,863ms`) and cold TTFT dropped **`-27.5%`** (`5,219ms → 3,785ms`).
2. **Warm loads stay near-zero (`1–2ms`) across all 3 tiers** with `keep_alive: "15m"`, eliminating inter-turn model reload penalties during multi-turn agent loops.
3. **Turn-0 wire prompt tokens fell `-63.3%` to `-65.7%`** across all 3 models (`~1,802 → ~646` tokens), clearing the `< 2K` Turn-0 budget with wide headroom.

---

### 3.2 Full ReactiveAgents Paired Arms — Pooled Summary (`n = 6` runs per arm)

> **Metric glossary:** `BTpS` = billed/total tokens per solve (`totalTokens / solved`); `SpS` = wall-clock seconds per solve (`totalWallSeconds / solved`); **First-Try Valid Target Tool** = Turn-0 tool call succeeded *and* invoked the task's actual target tool (`notion/notion-create-pages` or `file-read`) rather than a meta-tool (`recall`).

| Metric | Baseline (`13` tools) | Lean (`5` tools) | Delta (Lean vs Baseline) |
|---|---:|---:|---:|
| Visible tools at Turn 0 | `13` | `5` | **-61.5%** |
| Mean Turn-0 prompt tokens | `1,802.0` | `645.7` | **-64.2%** |
| Solve rate (`completed`) | `3 / 6` (`50.0%`) | `5 / 6` (`83.3%`) | **+33.3pp** |
| First-try valid tool call (any tool) | `3 / 6` (`50.0%`) | `5 / 6` (`83.3%`) | **+33.3pp** |
| First-try valid **target** tool/MCP call | `0 / 6` (`0.0%`) | `5 / 6` (`83.3%`) | **+83.3pp** |
| Empty-arg `{}` tool call rate | `0 / 5` (`0.0%`) | `0 / 5` (`0.0%`) | `0.0pp` (clean) |
| `tool-gate:block` hits | `0 / 6` (`0`) | `0 / 6` (`0`) | `0` (clean) |
| Mean TTFT | `28,296 ms` | `7,221 ms` | **-74.5%** |
| Median TTFT | `14,889 ms` | `2,598 ms` | **-82.6%** |
| Total tokens (6 runs) | `40,636` | `24,250` | **-40.3%** |
| **BTpS** (tokens / solve) | `13,545` | `4,850` | **-64.2%** |
| Total wall time (6 runs) | `237.79s` | `75.81s` | **-68.1%** |
| **SpS** (wall seconds / solve) | `79.26s` | `15.16s` | **-80.9%** |

---

### 3.3 Per-Tier Summary (`n = 2` tasks per tier per arm)

| Tier | Arm | Solved | First-Try Valid (Any / Target) | Mean Turn-0 Tok | Mean TTFT (ms) | Total Tok | Δ Tok | Total Wall (s) | Δ Wall |
|---|---|---:|---|---:|---:|---:|---:|---:|---:|
| `qwen3:4b` | Baseline | 1/2 (50%) | 1/2 (`recall`) / **0/2** | 1,821 | 14,889 | 19,922 | — | 65.20s | — |
| `qwen3:4b` | Lean | 1/2 (50%) | 1/2 (`file-read`) / **1/2** | 664 | 9,885 | 12,455 | **-37.5%** | 46.08s | **-29.3%** |
| `cogito:8b` | Baseline | 1/2 (50%) | 1/2 (`recall`) / **0/2** | 1,758 | 4,765 | 8,181 | — | 10.05s | — |
| `cogito:8b` | Lean | **2/2 (100%)** | **2/2 / 2/2** | 603 | 1,394 | 4,625 | **-43.5%** | 3.03s | **-69.9%** |
| `qwen3:14b` | Baseline | 1/2 (50%) | 1/2 (`recall`) / **0/2** | 1,827 | 65,235 | 12,533 | — | 162.54s | — |
| `qwen3:14b` | Lean | **2/2 (100%)** | **2/2 / 2/2** | 670 | 10,384 | 7,170 | **-42.8%** | 26.70s | **-83.6%** |

---

### 3.4 Complete Cell-by-Cell Paired Results (`n = 12` runs)

| Model | Task | Arm | Visible Tools | Turn-0 Prompt Tok | TTFT (ms) | Wall (ms) | Total Tok | Iters | Tool Calls | Empty `{}` | `tool-gate:block` | First Tool Call | First Valid | Solved |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---|
| `qwen3:4b` | `mcp-notion` | Baseline | 13 | 1,821 | 17,575 | 27,466 | 7,894 | 0 | 0 | 0 | 0 | `null` | `false` | `false` |
| `qwen3:4b` | `mcp-notion` | Lean | 5 | 664 | 17,907 | 44,141 | 10,689 | 1 | 0 | 0 | 0 | `null` | `false` | `false` |
| `qwen3:4b` | `file-read` | Baseline | 13 | 1,821 | 12,203 | 37,735 | 12,028 | 8 | 2 | 0 | 0 | `recall` | `true` | `true` |
| `qwen3:4b` | `file-read` | Lean | 5 | 664 | 1,862 | 1,941 | 1,766 | 4 | 1 | 0 | 0 | `file-read` | `true` | `true` |
| `cogito:8b` | `mcp-notion` | Baseline | 13 | 1,758 | 8,895 | 9,131 | 4,321 | 6 | 2 | 0 | 0 | `recall` | `true` | `true` |
| `cogito:8b` | `mcp-notion` | Lean | 5 | 603 | 2,359 | 2,570 | 3,147 | 4 | 1 | 0 | 0 | `notion/notion-create-pages` | `true` | `true` |
| `cogito:8b` | `file-read` | Baseline | 13 | 1,758 | 634 | 915 | 3,860 | 2 | 0 | 0 | 0 | `null` | `false` | `false` |
| `cogito:8b` | `file-read` | Lean | 5 | 603 | 429 | 458 | 1,478 | 3 | 1 | 0 | 0 | `file-read` | `true` | `true` |
| `qwen3:14b` | `mcp-notion` | Baseline | 13 | 1,827 | 81,662 | 90,882 | 7,372 | 2 | 0 | 0 | 0 | `null` | `false` | `false` |
| `qwen3:14b` | `mcp-notion` | Lean | 5 | 670 | 17,930 | 23,773 | 5,510 | 6 | 1 | 0 | 0 | `notion/notion-create-pages` | `true` | `true` |
| `qwen3:14b` | `file-read` | Baseline | 13 | 1,827 | 48,808 | 71,658 | 5,161 | 4 | 1 | 0 | 0 | `recall` | `true` | `true` |
| `qwen3:14b` | `file-read` | Lean | 5 | 670 | 2,837 | 2,923 | 1,660 | 4 | 1 | 0 | 0 | `file-read` | `true` | `true` |

### Key Diagnostic Findings

1. **Meta-tool distraction (`recall`) dominated Baseline Turn-0 tool selection:** In `100%` (`3/3`) of Baseline runs that made a tool call, the model's very first call was `recall` — wasting an iteration and context before ever touching the domain tool (`0/6` first-try target tool calls). In the Lean arm (`5` tools, meta-tools deferred), `5/6` (`83.3%`) called the exact target tool (`notion/notion-create-pages` or `file-read`) on Turn 0 with valid arguments on the first attempt.
2. **Lossless MCP schemas unlocked first-try nested-object tool calls on 8B and 14B:** Both `cogito:8b` and `qwen3:14b` called `notion/notion-create-pages` validly on the first try (`0` empty-arg `{}` calls, `0` `tool-gate:block` hits, `1` total tool call each), whereas Baseline `qwen3:14b` stalled at `81.7s` TTFT / `90.9s` wall time with `0` tool calls and failed.
3. **`qwen3:4b` on `mcp-notion` remained a small-model capability floor:** `qwen3:4b` emitted `0` tool calls on `mcp-notion` in both Baseline (`27.5s`) and Lean (`44.1s`, `10,689` tok). On `file-read`, however, Lean slashed `qwen3:4b` TTFT by **`-84.7%`** (`12,203ms → 1,862ms`), wall time by **`-94.9%`** (`37.7s → 1.9s`), and tokens by **`-85.3%`** (`12,028 → 1,766`).
4. **Massive end-to-end latency win on `qwen3:14b`:** Combining `predictNumCtx=8192` with Lean Turn-0 cut `qwen3:14b` total wall time by **`-83.6%`** (`162.54s → 26.70s`) while lifting solve rate from `1/2` to `2/2` (`+50pp`).

---

## 4. Verdict & Recommendations for Wave C / Spike 4

### Overall Verdict: **PROMOTE (Meets All 4 Decision-Rule Gates)**

All 4 pre-stated promotion gates passed across the 3 local tiers:
- Turn-0 prompt tokens: **`-64.2%`** (gate: `≥ -40%`)
- Solve rate: **`+33.3pp`** (`50.0% → 83.3%`, non-inferior on `4b`, `+50pp` on `8b` and `14b`) and first-try valid target tool rate **`+83.3pp`** (`0.0% → 83.3%`)
- Empty-arg `{}` calls and `tool-gate:block` hits: **`0`** in all 6 Lean runs
- Efficiency: **BTpS `-64.2%`**, **SpS `-80.9%`**, **mean TTFT `-74.5%`**

### Concrete Keep / Change / Promote Table (Wave C / Spike 4)

| Area / Mechanism | Action | Target Wave / Owner | Specific Next Step |
|---|---|---|---|
| **Lean Turn-0 tool surface (`5` tools, meta-tools deferred)** | **PROMOTE** | Wave C default-on (`reasoning-warden` / `tools-warden`) | Promote Lean Turn-0 surface as the default tool projection. Removing `recall` from Turn 0 eliminated `100%` of Baseline's wasted Turn-0 meta-tool calls and lifted target-tool first-try accuracy `0% → 83.3%`. |
| **Lossless MCP JSON Schema pass-through** | **PROMOTE** | Wave C default-on (`tools-warden`) | Keep lossless nested MCP schemas intact on Turn 0 (`0` empty-arg `{}` calls, `0` schema validation errors across `cogito:8b` and `qwen3:14b`). Never flatten or lossily summarize MCP `inputSchema` objects. |
| **Ollama `predictNumCtx` (8K default floor vs 32K) + `keep_alive: "15m"`** | **PROMOTE** | Wave C default-on (`llm-provider-warden`) | Promote dynamic `predictNumCtx` and `keep_alive: "15m"` for local Ollama runs. Delivered `-61.3%` cold TTFT and `-72.4%` warm TTFT on `qwen3:14b` and `-27.5%` cold TTFT on `cogito:8b` with near-zero warm loads (`1–2ms`). |
| **`qwen3:4b` nested MCP tool call stall (`mcp-notion`, 0 tool calls)** | **CHANGE** | Spike 4 (`reasoning-warden` + `llm-provider-warden`) | Investigate combining Lean Turn-0 + lossless MCP schemas with Spike 1's Arm E (`RA_ACT_OR_ANSWER=adaptive` constrained decoding) specifically for `≤ 4B` thinking models that emit prose instead of a tool call on complex MCP schemas. |
| **Trace isolation via `REACTIVE_AGENTS_HOME`** | **CHANGE** | Wave C hygiene (`harness-warden`, `packages/trace/src/paths.ts`) | Update `packages/trace/src/paths.ts` to fall back to `$REACTIVE_AGENTS_HOME/traces` when `REACTIVE_AGENTS_TRACE_DIR` is unset, preventing future benchmark scripts from leaking traces into `~/.reactive-agents/traces/`. |
| **Full H3 + Frontier Confirmation** | **KEEP (Gate before release)** | Spike 4 (`ablation-warden` / `harness-warden`) | Run the promoted Wave C bundle on the full H3 frozen suite (including `rw-7b`, `rw-9`, `h3-required-tools`, `h3-exact-value`) and confirm non-inferiority on frontier (`claude-haiku-4-5`) once `ANTHROPIC_API_KEY` is available. |
