---
"@reactive-agents/reasoning": patch
---

Two kernel fixes found in live QA.

A model that has already called a tool natively in the run and then ends a turn cleanly (`end_turn`/`stop`) with zero native calls now has that turn read as its answer. Before, tool-call-looking code examples in the prose (for example fenced `simulate_trigger({...})` in a "do not create it yet" plan) were extracted as text calls and executed, then spiralled in the unresolved-tool-call guard. Models that only print calls (no native call yet) keep the text route.

A permitted, cataloged tool whose name the task text states outright (exact name, hyphen/underscore variant, or an unambiguous short form after a server prefix) is now pinned onto the tool surface from iteration 0, even on a classified run where lazy disclosure would hide it. The deny-list and a non-empty allowlist still bound it, and explicit `disclosure: "discover"` keeps its load-on-demand contract.
