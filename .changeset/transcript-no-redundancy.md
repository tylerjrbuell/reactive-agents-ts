---
"@reactive-agents/ui-core": patch
"@reactive-agents/cortex": patch
---

Chat transcripts no longer repeat themselves: prose that restates the turn's thinking (or leads with it) is dropped from the message body, and the last no-tool iteration's text is shown once, as the answer, never also as prose.
