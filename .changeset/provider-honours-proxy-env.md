---
"@reactive-agents/llm-provider": patch
---

Provider HTTP now honours `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` (either case). Before, the Anthropic, OpenAI and Ollama SDK clients and the LiteLLM, discovery and pricing fetches connected directly even when a proxy was set, so an egress allow-list proxy was bypassed. With a proxy variable set they now tunnel through it (https targets use `HTTPS_PROXY`, falling back to `HTTP_PROXY`; `NO_PROXY` accepts hosts, domain suffixes, `host:port` and `*`). With none set, construction and behaviour are unchanged. On Node this uses a small built-in CONNECT tunnel (no new dependency); on Bun it uses fetch's native `proxy` option. Proxy credentials in the URL are sent only as `Proxy-Authorization` and never appear in errors. Known gap: the Gemini SDK (`@google/genai`) calls the global fetch and offers no hook, so on Node it still connects directly; Bun already honours the variables natively.
