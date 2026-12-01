---
type: plan
status: draft
created: 2026-11-30
tags: [plan, coding-agent, ollama-launch, harness, tui, domain-neutral, adoption]
---

# RA coding agent on the domain-neutral harness

**Owner direction (2026-11-30):** build an RA-style coding agent on our harness, aimed at `ollama launch`. **Constraint:** Reactive Agents stays a flexible, domain-neutral harness. The coding agent is a product composed from generic primitives (like Cortex). Test for every piece: would a research, ops or voice agent want it too? Yes: generic primitive in `packages/*`. No: composition in the coding app.

Evidence: code-read audit of v0.19.1 + dev (2026-11-30, no tests run). Upstream contract: [[../Recommended-Enhancements]] item L; `ollama launch` integrations are one Go runner in `cmd/launch/` plus a `registry.go` entry (install check `exec.LookPath`, install command, model flag, Ollama host); the upstream path is issue first, then PR (CONTRIBUTING.md); review is slow and selective (Atomic Agent PR #17992 open since August).

## What exists (reuse, do not rebuild)

`file-edit` (unique exact-match, validated, approval-gated), `file-write`, `grep`, `list-directory`, workspace scoping; deep shell security (allowlist, CWE blocklist, git guard, Docker/seccomp sandbox, process-group kill, per-command approval); complete approval system (block/detach, fail-closed, durable pause, `approveRun`/`denyRun`); plan mode (`ChatMode "plan"`), `todo` meta-tool, plan-execute-reflect; durable runs, tool-effect journal, `rax ps`/`attach`, process contract; small-model stack (healing pipeline, drivers, `num_ctx` probing, calibration, context tiers, disclosure); ChatEngine persistence and overflow hook; sub-agents; web search/fetch; Ollama images. Coupling check: no coding logic in kernel control flow; the git/gh read-only preset in tools is the one domain table, behind opt-in.

## Gaps by layer

| # | Gap | Layer | Owner | Blocks a usable agent |
|---|---|---|---|---|
| 1 | Interactive terminal UI: streaming event renderer, inline approval prompts, diffs for edits, Esc interrupt (`handle.stop`), multi-line input, session resume | G (renderer + approval contract) / D (slash commands, layout) | dx-warden (new `rax` interactive surface; renderer package TBD by spike) | critical |
| 2 | Edit-verify loop: run tests/typecheck after edits, feed diagnostics back | G (post-tool hook + verifier-command contract) / D (which commands, when) | runtime-warden + eval-warden (G), app (D) | critical |
| 3 | Undo/checkpoints: file pre-images per tool effect, revert | G (extends the tool-effect journal) | runtime-warden + tools-warden | high |
| 4 | Project instructions loader (AGENTS.md/CLAUDE.md discovery) | G loader / D content | runtime-warden | high |
| 5 | File-tool ergonomics: line-range read, recursive glob, .gitignore, multi-edit/patch, grep context lines, whitespace-tolerant `oldText` heal | G | tools-warden | high (small models) |
| 6 | Shell: streaming output (tool-progress event), managed background jobs | G | tools-warden + core-warden (event type) | medium |
| 7 | User settings file (model, permissions, allowlists), declarative hooks, CLI flags for workspace/terminal/approval mode | G (settings schema) / D (defaults) | dx-warden | medium |
| 8 | Model-written compaction summary by default for long sessions | G | kernel-warden (ablation required) | medium |
| 9 | Repo map / code index | D | app | later |
| — | Bugs found: playground `--tools` enables no built-ins; `--stream` loses history; recipe-code-assistant skill stale (`cwd`, `allowedTools`) | — | dx-warden, docs-warden | fix now |

## Sequence

1. **Spike (zero build):** record 5 real coding tasks on `qwen3:4b`/`cogito:8b` through `rax run` with `file-edit`/`grep`/`shell-execute`; count which gaps the traces actually hit (spike-before-build rule).
2. **Generic primitives first,** in gap order 5, 3, 2, 4, 6, each pinned red-on-cut and documented as builder features.
3. **Interactive surface (gap 1)** on the agent event stream, used by any agent (`rax chat --agent <file>`); the coding agent is one agent file plus defaults.
4. **Coding app composition:** an agent file + default tool set + prompts + verify commands; `rax code` (or an agent-file preset) as the launch command; 64k+ context default for Ollama.
5. **Bar before upstream:** measured result on the pre-registered follow-up (local-model proof), a recorded demo, clean install of `npm i -g @reactive-agents/cli`. Then the `ollama/ollama` issue, then the PR modeled on `cmd/launch/pi.go`.

## Spike result (2026-11-30, [[../../Research/Harness-Reports/2026-11-30-coding-agent-spike]])

2/30 pass across qwen3:4b, cogito:8b, qwen2.5-coder:7b. Runs hurt by primary cause: **N2** text tool calls never executed on the text-parse driver path (13; a wiring defect, every `supportsToolCalling: false` model, not coding-specific), **N1** false `success` on action tasks with no action (9 hurt, 25 false successes; shared terminal path), **N3** no workspace orientation at run start (4), gap 2 edit-verify (2), gap 5 file ergonomics (2); gaps 3, 4, 6, 8, 9 hurt 0. The build order changes to: N2 fix, then N1 + the verify-command half of gap 2 (ablation before default-on), then N3 with the gap-4 loader. All three are generic harness fixes, not coding features.

**Root-fix queue (owner, 2026-11-30: fix the highest-impact, most common harness defects at the root with canonical solutions).** Each fix lands once, in the shared path, with a test that fails without it:
1. N2 text-parse tool calls: **landed `101cc3870`** (resolver wired on every route; pin replays the recorded reply). Live re-check on qwen2.5-coder still to run.
2. N1 terminal gate grounded in the tool ledger, plus the verify-command contract: **landed opt-in `cf3b920fa`** (`harness.actionGrounding`, `harness.verifyCommand`). Ablation-warden run pending before default-on; docs-warden to document both switches.
3. N3 workspace orientation at run start, together with the AGENTS.md loader (runtime-warden), in progress.
4. N5 shell refusal hints that contradict the allowlist: one source for both (tools-warden), in progress, bundled with the N2 resolver follow-ups (dead `createToolCallResolver` branch, route-wrong "natively" hint).
5. N4 retry after `max_tokens` jumps to a 32k output budget and accepts degenerate repetition (owner found by tracing).
6. `tool-surface-resolved` event disagrees with the wire tool list (`tool-surface.ts:633`, kernel-warden).
7. `rax-diagnose` reports `cause=none` for false successes: needs an action-task rule (harness-warden).
8. `rax run` lacks workspace, terminal and approval flags (dx-warden; gap 7).

## Open decisions

- Command name and packaging (`rax code` vs an agent-file preset vs a separate `@reactive-agents/code` app).
- TUI library (ink vs a small renderer on readline): decide in the gap-1 spike; it must not enter core packages.
