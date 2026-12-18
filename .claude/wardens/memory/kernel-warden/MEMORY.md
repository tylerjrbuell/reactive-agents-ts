# kernel-warden memory

Durable lessons for kernel-warden missions. Loaded by `bun run warden memory load kernel-warden`.
Seeded 2026-12-16 from this warden's denies and dispatch rejections in `.wardens/ledger.jsonl` (2026-11-17 to 2026-12-16).
Changes land only through PR review (`bun run warden memory promote`); never edit this file from a mission.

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
