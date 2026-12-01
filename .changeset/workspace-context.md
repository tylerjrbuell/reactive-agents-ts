---
"@reactive-agents/runtime": minor
---

New opt-in `.withTools({ workspaceContext: true })` (default off; pending an ablation). Also available as `tools.workspaceContext` in an agent config.

At run start, the run's working directory is read from disk and added to the `Environment:` block of the system prompt. That directory is the run's `workspace`, else `.withTools({ workspace })`, else `process.cwd()`. Four entries are added:

- `Working directory`: the absolute path.
- `Workspace entries`: a sorted top-level listing, capped at 40 names. Directories end in `/`. Dot-entries and `node_modules` are skipped.
- `Workspace scripts`: the scripts that root manifests declare: `package.json` and `composer.json` `scripts`, `deno.json(c)` `tasks`, and `Makefile` targets. For example, `test = bun test`.
- `Project instructions`: `AGENTS.md`, else `CLAUDE.md`, capped at 4,000 chars with a truncation marker.

The block is built without an LLM call, so the same directory contents give the same bytes. It is generic: it reads only declared manifest scripts and guesses nothing about the language. Your own `.withEnvironment()` keys still come first, and they win on a name clash. With the option off, requests are unchanged. `run-started.config.mechanisms.workspaceContext` records whether the option was on. It never records the contents.
