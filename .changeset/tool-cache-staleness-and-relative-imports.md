---
"@reactive-agents/tools": patch
---

The tool result cache no longer serves stale results. Before, every tool not on a short name list was cached for 5 minutes. A `file-read` after a `file-write` returned the old content, and a test command re-run after a fix returned the old failing output.

- Caching is now opt-in per tool with `isCacheable: true`; a tool that omits it always runs.
- Any call of a tool that can change state (one that does not declare `mutatesExternalState: false`) clears the cache when it ends, whether it succeeded or failed.
- Cached entries are scoped by the run's file root, so the same relative path in another workspace is not served from the first one's cache.
- The cache key keeps nested arguments. Before, two calls that differed only in a nested field (such as `http-get` headers) shared one entry.
- `web-search` is the only built-in that opts in. `file-read`, `list-directory`, `grep`, `find`, `http-get`, `shell-execute` and `code-execute` always run, so a re-read after an outside edit (editor, child process, git checkout) returns the new content.
- `ToolResultCache` gains `clear()`, and `check`/`store`/`invalidate` take an optional `scope` argument.

`code-execute` now explains failed imports of workspace files. The code runs from a temporary file, so a JavaScript relative import such as `import { x } from "./m.mjs"` fails. The error now says so and names the absolute path to import instead of a bare "Cannot find module". In Python, `import m` where `m.py` is in the workspace now gets the same cause and a `sys.path.insert` line to add, instead of "not installed".
