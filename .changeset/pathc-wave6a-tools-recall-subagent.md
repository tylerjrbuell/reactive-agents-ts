---
"@reactive-agents/tools": patch
"@reactive-agents/runtime": patch
---

Path C Wave 6a harness fixes from post-Wave-5 Ollama reality traces:

- **Shell path guard (`FM-3`)**: Recognize long-flag git refs (`--refs/heads/...`, `--refs/tags/...`, `--refs/remotes/...`, `--refs/notes/...`, `--refs/pull/...`, `--refs/stash/...`) without `..` as git refs instead of extracting root-relative paths, while preserving absolute-path and symlink-escape confinement.
- **`recall` `in-entry-search` (`FM-4`)**: Rank matches in strict 3-tier priority (exact normalized substring > all non-trivial tokens AND match > IDF/rarest-token weighted partial fallback only when Tier 1 & 2 are empty), report truthful `totalMatches`/`truncated`, and include a 1-line aggregation hint pointing to the spilled file path when truncated.
- **`manage-agents` `continue` (`FM-2`)**: Allow continuing settled `failed` and `partial` sub-agents with their retained history plus fallback instructions (widening stale per-spawn tool restrictions on failed/partial retries), reject `stopped` sub-agents cleanly with `not-resumable`, alias `action: "wait"` to `"await"`, and return an explicit `wait`/`steer` repair hint when a child is still running.
