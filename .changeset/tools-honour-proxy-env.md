---
"@reactive-agents/tools": patch
---

MCP HTTP and SSE transports, the MCP registry (Docker Hub) fetch, the web-search providers and the crypto-price tool now route through `HTTPS_PROXY` / `HTTP_PROXY` and honour `NO_PROXY`, reusing the provider proxy helper from `@reactive-agents/llm-provider`. With none of the variables set, behaviour is unchanged. `http-get` (DNS-pinned SSRF guard) is not routed through a proxy. Proxy credentials go only in `Proxy-Authorization`, never in errors or logs (GitHub #304).
