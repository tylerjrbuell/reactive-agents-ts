---
"@reactive-agents/cortex": patch
---

"Export as code" and the agent file export now give the same result whether you open them from the Saved agents card or from the Lab edit screen. Both go through one normalization (the Builder's defaults merged under the stored config), so a saved agent with a partial fallbacks, meta-tools or memory block no longer exports different code from the card than from the edit screen. The edit screen also no longer overrides a blank agent name with a placeholder.
