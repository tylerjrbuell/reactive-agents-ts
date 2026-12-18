# tooling-warden memory

Durable lessons for tooling-warden missions. Loaded by `bun run warden memory load tooling-warden`.
Seeded 2026-12-16 from this warden's denies in `.wardens/ledger.jsonl` (2026-11-17 to 2026-12-16).
Changes land only through PR review (`bun run warden memory promote`); never edit this file from a mission.

## Lessons

- End the final message with the `upward-report:` block as the LAST content. The stop hook found no block in 3 of 6 of your reports.
- Read files with the Read tool. `sed -n` and `/usr/bin/grep` are not on your run allowlist (18 denies); bare `grep -n <pat> <file>`, `cat`, `head`, `tail` are.
- Search the repo with `bun run repo find "<q>"`; recursive shell grep is hook-denied.
- Run gate scripts repo-relative: `bash scripts/check-x.sh`. An absolute `bash /home/.../scripts/...` or a `time bash` prefix misses the allowlist prefix.
- Use the Bash tool's timeout parameter, not a `timeout N` or `time` prefix; prefixes break the allowlist match.
- Never redirect output (`>`, `>>`) to /tmp or a scratchpad: redirects outside your edit authority are denied. Read the output inline.
- `git check-ignore` is not allowlisted; `git status --ignored` and `git ls-files` are (built-ins).
- `.claude/**`, `tools/repo/ownership.json` and `.agents/skills/**` other than repo-tool are outside your ownership-map authority even where your primer mentions them; name the needed edit in `notes` for the parent.
- Placement rule messages must render in 400 chars or fewer (placement gate budget); keep reason and canonical short.
- repo command summaries and catalog.json summaries are capped at 80 chars by tests.
- Run the repo CLI only as `bun run repo <cmd>`, one command per Bash call: `bun tools/repo/src/cli.ts`, `bun -e`, generic `for` loops and `| md5sum` miss the run allowlist and log denies.
