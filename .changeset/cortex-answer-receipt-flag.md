---
"@reactive-agents/cortex": patch
"@reactive-agents/ui-core": patch
---

A Cortex chat answer and a desk run's Answer panel now show a short flag when the run's receipt says the answer was not backed by the run: no tool call, a hole in the evidence trail, or a verifier that did not pass. "Open receipt" jumps to the Receipt tab. The flag reads fields the receipt already carries (new ui-core `answerFlagOf`); there is no per-statement check, so it never says which statement failed. The Receipt copy is clearer too: `tool-grounded` now says it grades the run as a whole, and `ungrounded` says that tool output reported in the answer has no tool call behind it.
