# harness-warden memory

Durable lessons for harness-warden missions. Loaded by `bun run warden memory load harness-warden`.
Seeded 2026-12-16 from this warden's denies and dispatch rejections in `.wardens/ledger.jsonl` (2026-11-17 to 2026-12-16).
Changes land only through PR review (`bun run warden memory promote`); never edit this file from a mission.

## Lessons

- End the final message with the `upward-report:` block as the LAST content. The stop hook found no block in 10 of 11 of your reports.
- No `VAR=... ; cmd` shell-variable prefixes (`S=/tmp/...`, `R=/home/...`, `D=...`: 140+ denies). Write the literal repo-relative path in each command.
- Read files with the Read tool. `sed -n` (58 denies) and `/usr/bin/grep` (60+ denies) are not on your run allowlist; bare `grep -n <pat> <file>`, `cat`, `head`, `tail` are.
- No `$(...)` command substitution (65 denies) and no `(cd dir && ...)` subshells: use repo-relative paths from the repo root.
- Use the Bash tool's timeout parameter, not a `timeout N` prefix (23 denies). For a long cell run, stay in the foreground in chunks of 590 s or less.
- Do not write helper scripts to /tmp or a scratchpad and run them (`bash /tmp/.../wait.sh`, `python3 /tmp/...`): outside your authority. Put a reusable probe under `packages/benchmarks/src/spikes/` or the report's own directory in `wiki/Research/Harness-Reports/`.
- `date -u`, `curl`, `chmod +x` are not allowlisted. Take the date from the brief; reach a local server through the repo's bench CLI.
- `.changeset/*.md` and `apps/docs/**` are outside your authority (6 dispatches rejected). Put the changeset or doc text in `notes` for the parent.
