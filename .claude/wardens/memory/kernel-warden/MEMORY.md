# kernel-warden memory

Durable lessons for kernel-warden missions. Loaded by `bun run warden memory load kernel-warden`.
Seeded 2026-12-16 from `.wardens/ledger.jsonl`; enriched 2026-12-18 with verified domain invariants from recent PRs.
Changes land only through PR review (`bun run warden memory promote`); never edit this file from a mission.

## Domain invariants & anchors

- **Sole output writer**: `commitDeliverable()` in `packages/reasoning/src/kernel/loop/runner-helpers/deliverable.ts` is the only non-null writer of `KernelState.output` (source-scan pinned).
- **Single max-iterations accessor**: read caps via `maxIterationsOf()` in `packages/reasoning/src/kernel/state/max-iterations.ts`; never copy fallback defaults (source-scan pinned).
- **Terminal outcome & metadata**: build receipt facts in `packages/reasoning/src/kernel/state/terminal-receipt-facts.ts`; type extra meta as `TerminalExtraMeta` (forbids `terminatedBy`); declare any new strategy-emitted key on `ReasoningMetadataSchema` and pin against `RESERVED_RELAY_KEYS`; classify every `KernelMeta` key as run-carried or per-pass.
- **Background work**: register fire-and-forget async work on `BackgroundWork` (`packages/core/src/services/background-work.ts`) so layers join before closing (`tests/kernel/iterate-learn-seam-background-work.test.ts`).
- **Tool-observe & gate events**: early returns in `tool-observe.ts` and think-phase tool-gate refusals must still emit `ToolCallStarted`/`ToolCallCompleted` (`replaced: "tool-policy"` on gate refusals).
- **Input-prefetch exclusion**: cue-word matching must ignore matches inside paths, URLs, and hyphen/slash-joined tokens.
- **Comment ceiling**: `kernel/loop/` is guarded by `check-comment-ceilings`; keep comments minimal and run `bun run repo verify packages/reasoning` before reporting.

## Lessons

- End the final message with the `upward-report:` block as the LAST content. The stop hook found no block in 9 of 11 of your reports.
- Read files with the Read tool. `sed -n` (98 denies) and `/usr/bin/grep` (115 denies) are not on your run allowlist; bare `grep -n <pat> <file>`, `cat`, `head`, `tail` are.
- Search the repo with `bun run repo find "<q>"`; recursive shell grep is hook-denied.
- No `$(...)` command substitution (35 denies) and no `VAR=... ; cmd` shell-variable prefixes: write the literal repo-relative path.
- Use the Bash tool's timeout parameter, not a `timeout N` prefix (16 denies); the prefix breaks the allowlist match.
- No `python3 -c`, `for f in ...` loops or `bun install`: none are allowlisted. Run `bun run repo test <paths>` for tests.
- Never redirect output (`>`, `>>`) to /tmp or a scratchpad, and never Edit scratch files there: both are outside your edit authority.
- Confidence 0.7 or higher needs a `verification` list (commands you ran + result), even on a read-only mission; use `files-changed`, not `changed-files`. A 2026-12-16 probe report failed `check-report` on this.
- `.changeset/*.md` is outside your authority (7 dispatches rejected for it). For user-visible behavior, put the changeset text in `notes` and the parent writes it.
