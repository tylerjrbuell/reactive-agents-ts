---
"@reactive-agents/tools": patch
---

shell-execute now forwards `DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR` to a shell granted `gh` (or `gws`) that has no token, so a login stored in the Linux Secret Service keyring works. Empty `GH_TOKEN`/`GITHUB_TOKEN` values are no longer forwarded, and config dirs fall back to `os.homedir()` when `HOME` is unset. The classifier treats `.config/gh` and `.config/gws` as secret paths. `discover-tools` accepts `names: ["<server>/*"]` to load every tool of one MCP server.
