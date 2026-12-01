---
"@reactive-agents/llm-provider": patch
---

Security: the Ollama ambient/stored key gate now treats `0.0.0.0`, `::`, IPv4-mapped loopback (`::ffff:127.0.0.1`), `localhost.` and `*.localhost` as local, so `OLLAMA_API_KEY` or a stored key is withheld from them. Before, only `localhost`, `::1` and `127.x.x.x` counted as local.
