---
"@reactive-agents/llm-provider": patch
---

Proxy support hardening. Abort listeners the proxy path adds to a caller's `AbortSignal` are now removed when the request ends, so a long-lived signal no longer collects listeners. Only `http://` proxy URLs are supported (the connection to the proxy itself is plain TCP). An `https://` value in `HTTPS_PROXY` or `HTTP_PROXY` now fails with a message that names the variable and says only `http://` proxy URLs are supported; the message never includes proxy credentials. The model-parameter argument of `createLLMProviderLayer` now has the exported type `ProviderModelParams`.
