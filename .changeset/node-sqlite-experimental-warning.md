---
"@reactive-agents/runtime-shim": patch
---

On Node, opening a database no longer prints `ExperimentalWarning: SQLite is an experimental feature and might change at any time`. The shim filters that one warning while it loads `node:sqlite` and then puts `process.emitWarning` back, so every other process warning (deprecations, other experimental features in your code) still prints. No `NODE_OPTIONS` or `--no-warnings` is involved. Bun is unchanged. If your own code loads `node:sqlite` before the shim does, Node prints the warning as before.
