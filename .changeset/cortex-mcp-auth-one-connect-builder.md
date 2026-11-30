---
"@reactive-agents/cortex": patch
---

Cortex MCP servers: the tool playground now connects with the server's saved OAuth config (it used to drop `auth`), and Refresh tools, Test and the playground all build their connection from one place. A playground call to a server that needs a login answers with the same "sign in required" outcome as Test, with a hint to use Sign in. Saved `auth` is validated (client_credentials, private_key_jwt, authorization_code including a static client and redirect port, or `false` to skip a stored login); a malformed one is refused instead of saved. `auth: false` now survives editing a server in the form.
