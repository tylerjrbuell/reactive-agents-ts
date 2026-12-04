---
"@reactive-agents/reasoning": patch
---

In a chat run whose task inlines the conversation history, the system prompt's `Goal:` line now carries only the current turn (`KernelInput.currentTurnText`) instead of repeating the whole transcript. The history still reaches the model once, in the first user message. Runs without `currentTurnText`, or whose task does not contain it, render unchanged.
