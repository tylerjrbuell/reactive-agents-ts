---
"@reactive-agents/reasoning": patch
"@reactive-agents/reactive-intelligence": patch
---

Finished file work is no longer reported as a failure because of the text around it. When every file the task asked for has been written, a run that reaches its iteration limit now ends as a success on that work. Before, it ended unfinished, with a failed terminal decision and a stale "here's the plan" preamble as its answer. A final reply that only asks to continue ("Would you like me to proceed?") no longer fails such a run either. The answer is then the write confirmations from the tool itself. Runs with a missing file still never succeed.

The tool-failure early stop now gives the model one more chance when it has named another route and not tried it yet. That route is a file that exists in the workspace or a tool it can call. After repeated identical failed calls, the redirect names that route. The run is stopped only if the model ignores a redirect that named it, and only while iterations remain.
