# runtime-warden memory

Durable lessons for runtime-warden missions. Loaded by `bun run warden memory load runtime-warden`.
Seeded 2026-12-18 from `.wardens/ledger.jsonl` (436 denies, 15 rejected dispatches, 14 malformed reports) and recent PRs.
Changes land only through PR review (`bun run warden memory promote`); never edit this file from a mission.

## Domain invariants & anchors

- **Primer correction — strategy switching is OPT-IN**: `packages/runtime/src/runtime.ts:346` (`capabilities/registry.ts:251`) disables it unless `enableStrategySwitching === true` (and off under `withLeanHarness()`). Do not revert to default-on.
- **One reconciled `TerminalOutcome`**: `run()` and `runStream()` derive terminal outcome through one shared path; pinned by `packages/runtime/tests/terminal-outcome-single-read.test.ts`.
- **Stream owns its producer**: abandoning or cancelling a stream (`runStream()` or A2A `tasks/cancel`) must stop the underlying run (`tests/stream-consumer-close-stops-producer.test.ts`, `tests/agent-stream-cancel.test.ts`).
- **Background work joins on dispose**: async work spawned during execution registers on `BackgroundWork` so `dispose()` joins before layers close (`tests/background-work-dispose.test.ts`).
- **Config & wither censuses**: every `AgentConfig` key and builder wither must take real effect or be marked deprecated; unwired keys fail `tests/config-key-census.test.ts`, `tests/config-field-census.test.ts`, or `tests/wither-census.test.ts`.
- **Two test directories**: guard/ceiling pins live in `packages/runtime/test/` (`as-unknown-as-ceiling.test.ts`, `composable-layer-ceiling.test.ts`, `no-silent-swallow-floor.test.ts`); feature/seam tests live in `packages/runtime/tests/`. `engine/` is also guarded by `check-comment-ceilings`.
- **No wall-clock flakes**: assert structural or poll counts instead of wall-clock bounds in tests.

## Lessons

- End the final message with the `upward-report:` block as the LAST content (14 of 20 reports were malformed).
- Confidence 0.7 or higher needs a `verification` list (commands you ran + result), even on a read-only mission; use `files-changed`, not `changed-files`.
- Read files with the Read tool. `sed -n` and `/usr/bin/grep` are not on your run allowlist; bare `grep -n <pat> <file>`, `cat`, `head`, `tail` are. Search with `bun run repo find "<q>"`.
- No `$(...)` command substitution (26 denies), no `VAR=... ; cmd` prefixes, no `for` loops, and no `timeout N` prefix (use the Bash tool's timeout parameter).
- Never redirect output (`>`, `>>`) or `Write` to `/tmp` or a scratchpad (20+ denies): both are outside edit authority.
- `.changeset/*.md` (15 rejected dispatches), `wiki/**`, and `README.md` are outside your authority; `bun run --cwd apps/docs metrics:sync-readme` is not allowlisted (only `metrics` is). Put changeset text in `notes` for the parent.
