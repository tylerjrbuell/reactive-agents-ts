---
"@reactive-agents/llm-provider": patch
---

Ollama tolerates syntactic JSON slips from small local models without spending a retry.

Structured output now accepts fenced JSON and trailing commas (the schema still validates the result). A forced tool call (`toolChoice: "required"`) accepts the same slips and stringified-JSON `arguments`. Native `tool_calls` whose `arguments` arrive as a JSON string are parsed to an object, also on the streaming path. Non-JSON input is left unchanged.
