---
"@reactive-agents/cortex": minor
---

Cortex state is now per user. The default data folder is `~/.reactive-agents/cortex` (override with `rax cortex --data-dir <dir>`, `REACTIVE_AGENTS_CORTEX_DIR`, `startCortexServer({ dataDir })` or `dbPath`), so Cortex shows the same desk, agents and MCP servers from any folder. Provider keys saved in Settings now live in the framework's per-user key store `~/.reactive-agents/keys` (same encrypted format), where `rax keys` and `resolveProviderKey` see them; the API still returns masks only.

Upgrading: an existing `./.cortex/cortex.db` in the start folder keeps being used, with a notice. Start once with `rax cortex --migrate` (or `REACTIVE_AGENTS_CORTEX_MIGRATE=1`, or `migrateLegacyData: true`) to copy it into the per-user folder (a consistent SQLite snapshot; only when the target is empty) and to copy its saved keys into the per-user key store (only when that store is empty). Nothing is moved, overwritten or deleted; delete the old `.cortex/secret.key` once you are satisfied. Keys are never copied on a plain start, and a `.cortex/` that is not private to you (another owner, group or world access, or a symlink, as in a downloaded repository) is ignored with a notice.

Security hardening in the same release:
- An imported agent file can no longer add MCP servers, gateway settings or remote A2A agents through the generic framework overrides (`rawConfig`); dropped keys are listed in the import notes. Builds take MCP servers only from saved, enabled servers.
- The API accepts a `localhost` page only from Cortex's own port, `CORTEX_UI_PORT` (the Vite dev UI) and the `CORTEX_URL` port, so a page served by another local program cannot call it.
- Request bodies are capped at 32 MB (was Bun's 128 MB default).
- `elysia` raised to `^1.4.29` (GHSA-9643-4qgh-g8mx).
