---
"@reactive-agents/cortex": patch
---

Picking a saved prompt that contains `{{name}}` placeholders (Beacon bar, Lab task field, chat composer) now opens a small fill step for each variable, pre-filled with its last-used value, and inserts the body with the values substituted. Cancel inserts nothing; prompts without placeholders insert instantly as before.
