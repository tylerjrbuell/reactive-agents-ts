---
"@reactive-agents/cortex": patch
---

The agent settings panel's Export now opens the same export dialog as the Saved agents card and the Lab header (TypeScript or Open Agent Spec, include-variables switch), named after the agent, and its Import uses the Lab's agent-file import (old raw config files still load). A saved or imported agent whose `variables` is a record, null or a string no longer crashes the panel: it is coerced to a variable list once, wherever a config is loaded.
