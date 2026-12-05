---
"create-reactive-agent": patch
---

A keyless first run no longer ends in a key error. Without `--provider`, the scaffolder now picks the provider whose API key is set in your environment, else `ollama` (local, no key), the same rule as `rax init`; it used to default to `anthropic`. The missing-key message in generated projects now also names the keyless options (`npx rax demo`, or scaffold again with `--provider=ollama`).

The `cloudflare-worker` template answers with the fix instead of calling OpenAI while `.dev.vars` still holds the `your-key-here` placeholder. Its `start` script now runs `wrangler dev` (it used to serve or exit silently), it pins `wrangler@^4` (no out-of-date warning), and it no longer writes an unused `.env.example`.

Smaller fixes: the generated `AGENTS.md` no longer says to add `.withTracing()` before `rax diagnose cause latest` (runs record a local trace by default); Ollama projects print `Cost: $0 (local)` instead of `$0.000000`; the `ollama pull` next step and README note the ~2.5 GB download; an unknown answer at an interactive prompt prints the choice it falls back to.
