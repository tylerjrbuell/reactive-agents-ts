---
"@reactive-agents/reasoning": patch
---

A run you stop no longer returns a raw tool result as its answer. Before, a stop could ship a fetched file or raw JSON when the model had not written an answer yet, or even after it had written a summary. Now a stopped run returns the model's latest text, including text the exit gate held back. If the model wrote nothing, the output is empty and the result explains that the run was stopped on request. Runs that end any other way still fill an empty output from the gathered tool results.
