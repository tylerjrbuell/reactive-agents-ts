---
"@reactive-agents/runtime-shim": minor
---

`secureServe` accepts an `authenticate(req)` hook as an alternative to a static `token`, for custom auth such as OAuth bearer tokens. The hook returns `{ ok: true, auth }`, and `fetch(req, auth)` receives that value. It can also return `{ ok: false, response }`, and that response is sent as is. A hook that throws fails closed: the client gets a bare 401 that does not include the error message. With `authenticate` set, a non-loopback bind is allowed. The 1 MiB body cap still runs first, so the hook never runs on an oversized request. `token` and `authenticate` cannot be used together: passing both is a type error and rejects at startup with `SecureServeConfigError`. Existing callers that pass `token` and a one-argument `fetch` need no changes.
