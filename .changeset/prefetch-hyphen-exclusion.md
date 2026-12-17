---
"@reactive-agents/reasoning": patch
---

Input prefetch no longer treats hyphenated or slash-joined words such as `no-op` as exclusion cues, so a named input file after them is still read (#394, follow-up to #342).
