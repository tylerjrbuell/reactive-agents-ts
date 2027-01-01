---
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
---

Path C Wave 8e small-model leverage fixes:

- Classify shell control-flow keywords by worst inner command in both the SDK allowlist validator and `ToolEffect` classifier, allow lexically bound local variables in `sleep`/loops while keeping unbound env vars blocked, and classify workspace-confined `curl` GET `-o`/`--output` as `write` (refused in `read-only` posture or outside workspace roots).
- Append a concise 1-line reactive peek hint on stderr-only `shell-execute` structured parse/filter failures (`jq: error`, `parse error`, `Cannot index`, `awk:`, `sed:`) with empty stdout.
- Add a single reactive exit-gate retry with `toolChoice: "required"` (preserving `promptPrefixHash` via trailing guidance) when a `0`-tool `end_turn` response narrates an unexecuted intent to invoke an available domain tool.
