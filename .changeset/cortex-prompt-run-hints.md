---
"@reactive-agents/cortex": minor
---

Saved prompts can bring run settings, completing the task recipe next to tools: a strategy, a provider and model, a workspace, and skills (names to activate and skill folders). Set them in the prompt editor under "Run settings this prompt brings". Picking the prompt (Beacon bar, Builder task field, chat composer, `/prompt`) applies the ones set: strategy, provider, model and workspace replace the current value, skills are added to the existing ones, and an unset setting changes nothing. The toast names what changed ("Set strategy plan-execute-reflect, model qwen3:14b") with Undo, which restores the previous value of only the settings the pick changed and leaves any you changed since. A setting that cannot be used (unknown strategy, provider without an API key, a workspace the server refuses) is skipped and named, and a skipped provider skips its model. Stored in the existing `attachments_json` blob; older prompts read unchanged.
