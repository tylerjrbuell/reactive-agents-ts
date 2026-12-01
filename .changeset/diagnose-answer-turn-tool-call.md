---
"@reactive-agents/trace": patch
---

`rax-diagnose attribute` has a new reason, `harness:answer-turn-tool-call`. The exit gate grants one answer turn with no tools. When the model calls a tool on that turn instead of answering, the harness refuses the call, and the run fails with no later turn, the run now gets this reason. Before, it read `harness:tool-not-offered`, which suggested a disclosure gap although the harness withheld the tools on purpose. The verdict stays `harness`: the harness failed the run instead of answering from the evidence it held. It is decisive when a domain tool had already succeeded, and `probable` otherwise.

`harness:tool-not-offered` no longer fires on a turn the harness withheld tools from on purpose: the answer turn, or the strike-2 withhold of the unresolved-tool-call guard.
