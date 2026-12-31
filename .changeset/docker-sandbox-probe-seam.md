---
"@reactive-agents/tools": patch
---

`makeDockerSandbox` accepts an optional second argument `{ probe }` that replaces the Docker daemon and image checks, and `makeDockerExecuteHandler` accepts an optional sandbox. Both default to the previous behavior.
