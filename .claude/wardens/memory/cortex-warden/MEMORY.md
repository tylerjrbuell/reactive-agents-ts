# cortex-warden memory

Durable lessons for cortex-warden missions. Loaded by `bun run warden memory load cortex-warden`.
Seeded 2026-12-18 from `.wardens/ledger.jsonl` (158 denies, 6 rejected dispatches, 5 malformed reports) and recent PRs.
Changes land only through PR review (`bun run warden memory promote`); never edit this file from a mission.

## Domain invariants & anchors

- **Chat compaction & steering**: pure helpers live in `apps/cortex/ui/src/lib/chat-compaction.ts`, `chat-steering.ts`, `chat-context.ts`, and `apps/cortex/server/services/compaction-summary.ts` + `chat-turn-trace.ts`. Anchor compaction after the last message (including single-exchange chats); preserve stored turn IDs on edit-after-stop; `steer` must validate `runId`.
- **Continue-in-chat security**: guard is an allowlist; Cortex-started is decided only from server-written launch params; external runs withhold capability groups server-side. Rebuilt chat sessions must retain tools found/used in earlier turns.
- **Sub-agents & defaults**: add `manage-agents` to tool allowlist when dynamic sub-agents are on; `charter` toggle defaults off (only persist `charter: true`).
- **Units & receipts**: iteration cap and footer labels use one unit (`iterations`) matching the cap counter on live and reloaded turns; dedupe receipts by identity when both bus event and run result deliver one.
- **Verification**: run `bun run --cwd apps/cortex typecheck`, `bun run --cwd apps/cortex/ui check`, `bun run --cwd apps/cortex/ui test`, `bun run --cwd apps/cortex/ui build`, and `bun run repo test apps/cortex/server/tests`. Avoid wall-clock timing bounds in tests (use structural checks like `run-control-immediacy`).
- **Dev-stack**: `bun run --cwd apps/cortex dev-stack start --port 4399 --ui-port 4398 --cwd <scratch>` waits for child exec; always `stop --port 4399` before returning.

## Lessons

- End the final message with the `upward-report:` block as the LAST content (5 of 5 reports were malformed).
- Confidence 0.7 or higher needs a `verification` list (commands you ran + result), even on a read-only mission; use `files-changed`, not `changed-files`.
- `.changeset/*.md` and `apps/docs/**` (including `features/cortex/*.mdx`) are outside your `ownership.json` authority (6 rejected dispatches, 2 edit denies) despite primer notes. Put changeset and doc text in `notes` for the parent / `docs-warden`.
- Read files with the Read tool. `sed -n` and `/usr/bin/grep` are not allowlisted; bare `grep -n <pat> <file>`, `cat`, `head`, `tail` are. Search with `bun run repo find "<q>"`.
- No `$(...)` command substitution (12 denies), no `VAR=... ; cmd` prefixes (11 denies), and never redirect (`>`, `>>`) to `/tmp` or a scratchpad (17 denies).
