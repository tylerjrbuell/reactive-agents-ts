---
"@reactive-agents/reasoning": patch
---

An answer that claims a tool ran or returned a result, when no successful call to it exists in the run, is no longer accepted as success. The exit gate asks for one correction, then ends the run with a labelled partial result.
