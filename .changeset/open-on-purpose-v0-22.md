---
"reactive-agents": patch
---

Open on purpose in v0.22.0: these are known and tracked, and not fixed in this release.

- A2A v1.0 alignment (agent-card.json, `SendMessage`, JWS-signed cards) is deferred to the next arc (#368).
- The per-model reliability matrix is partial (#316): `claude-sonnet-4-6` and `gpt-4o-mini` are not measured.
- Anthropic cache breakpoint on the system block, and an explicit breakpoint on Bedrock (#371).
- `input-prefetch` exclusion cue matches `no` inside file paths such as `-no-` (#342).
- Persistent Bot Mode RFC (#335) and a pluggable RunStore / budget store with a Postgres implementation (#313) are not started.
- The semver window for public-surface flips (Promise to Effect delegates, typed runtime field, rejection identity upgrades) is undecided (#288).
