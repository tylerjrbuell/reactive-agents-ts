---
"@reactive-agents/tools": patch
---

`code-execute` reports failure truthfully and runs in the workspace.

- **Typed failure.** A failed call now returns `success: false` with `failureKind`: `"not-executed"` (the input never reached an interpreter: unsupported language, shell input, a storage key, missing `python3`, Docker unavailable), `"failed"` (the code ran and failed: syntax or runtime error, non-zero exit, missing library) or `"timed-out"`. `ToolService.execute` reports these calls as `success: false` and copies the kind to the new optional `ToolOutput.failureKind`. Any tool can use this: return `{ success: false, failureKind, error }` from the handler. `ToolFailureKind`, `ToolFailureKindSchema` and `failureKindOf` are exported.
- **Workspace working directory.** On the host sandbox the code now runs in the run's file root, the same directory `file-read` and `file-write` resolve relative paths against, so `open('data.csv')` reads the workspace file. If that root is not an existing directory the code runs in `/tmp` as before, and the result carries a `workdirNote` saying so. The workspace's `.env` is not loaded and its `bunfig.toml` is ignored (`bun --no-env-file` with an empty config). Python runs in isolated mode (`-I`), so modules planted in the shared temp directory cannot shadow the standard library. Host mode is still not isolated; Docker mode is unchanged.
- **Language contract.** Unlabeled code that is clearly Python (a Python-only line and no JavaScript marker) runs as Python and the result says so in `languageNote`. An unsupported language returns an error that lists the supported labels. A missing third-party module or npm package returns an error that says only built-in modules are available.
