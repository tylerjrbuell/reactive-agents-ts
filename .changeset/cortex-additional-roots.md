---
"@reactive-agents/cortex": patch
---

Cortex agents can use extra directories. The Lab builder's **Shell and workspace** section has an **Extra directories** list: each entry is a path (`/data`, `~/Downloads`) with **Read only** or **Read and write** access, mapped one-to-one onto the framework's `.withTools({ additionalRoots })`. Nothing is granted unless listed, and a writable directory shows a warning badge.

The list reaches the built agent on every path (desk runs, gateway agents such as a Telegram agent, and a chat bound to a saved agent), round-trips through Save, Export as code and agent files, and agents saved before it load unchanged. The run view's vitals line shows the extra directories a run actually had, read from the run's recorded configuration.
