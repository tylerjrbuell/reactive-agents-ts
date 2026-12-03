---
"@reactive-agents/cortex": patch
---

Cortex now declares `@reactive-agents/reasoning` as a dependency, so strict installers (pnpm) start it. The server imports the package at run time; before this it resolved only because `@reactive-agents/runtime` depends on it and the package hoisted.
