---
"@reactive-agents/reasoning": minor
---

Pause and stop now take effect during a model call. Before, they waited for the next kernel pass boundary. The kernel races each think step against the run controller's `onInterruption` seam:

- `stop()` during a model call cuts the call in well under 500 ms. Before, it waited for the call to return: about 3 s on a 3 s call. The run keeps its last committed state and ends through the usual stop exit, so `resumeRun` continues from there.
- `pause()` during a model call cuts the call and issues it again after `resume()`.
- A running tool is never cut by pause or stop. Both wait for the tool to return, keep its result, and then take effect at the next boundary. A cut tool's outcome is unknown, and a resumed run would call it again, which can repeat a write.
- `terminate()` still cuts a running tool. The durable tool-effect log now records that call as `{ status: "interrupted", kind: "terminate" }`.

Controllers without `onInterruption` keep the old behavior: control takes effect at the pass boundary.
