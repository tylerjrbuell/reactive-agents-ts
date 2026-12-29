---
"@reactive-agents/tools": patch
"@reactive-agents/llm-provider": patch
"@reactive-agents/reasoning": patch
---

Security and reliability fixes: the read-only shell and `file-write` no longer escape `fileRoot` through symlinks (including dangling ones); Gemini, LiteLLM and Anthropic streams that end early now fail cleanly instead of dispatching partial tool calls or hanging; a sub-agent's `answer` no longer satisfies the parent run's requirement.
