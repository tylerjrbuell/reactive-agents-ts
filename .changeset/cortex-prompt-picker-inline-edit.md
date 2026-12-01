---
"@reactive-agents/cortex": patch
---

The prompt picker (the prompt library button and `/prompt`) can edit a prompt in place. Press **E** on a row, click its Edit button, or type `/prompt edit <name>` to change the name and text, then choose **Use once** (inserts the edit without saving) or **Save and use**. Tools and run settings the prompt brings still apply, and an unsaved edit is not counted as a use of the saved prompt. The Lab prompt editor and the inline editor now share one set of text fields.
