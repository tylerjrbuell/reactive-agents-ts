---
"@reactive-agents/tools": patch
"@reactive-agents/cortex": patch
---

Execution Convergence Stage 2A — subtractive tools & Cortex surface cleanup:

- **Tools (`@reactive-agents/tools`)**:
  - Replace separate `sed`/`awk` inline scanners in `shell-path-guard.ts` with a single table-driven inline expression scanner covering `jq`, `sed`, `awk`, `grep`, `python`/`python3`, `node`, and `bun`, preventing arithmetic expressions like `jq 'add / length'` from triggering false outside-sandbox `"/"` refusals while preserving all outside-sandbox absolute path blocks.
  - Recognize script-local variable bindings assigned inside quoted `<<'EOF'` heredoc bodies while keeping host/secret env vars and outer references strictly blocked.
  - Provide consistent session `/tmp` scratch parity across `shell-execute`, `file-read`, and `file-write` when executing inside `/tmp/rax-scratch/<id>` or `/tmp/oacp-.../rax-scratch/<id>`, while strictly blocking other sessions' scratch directories and symlink escapes.
  - Classify GET-only `curl -o` targeting workspace or session scratch combined with read-only inspection (`$(wc -c < ...)`, `head`, `tail`, `jq`, `echo`, `cat`) as `write` instead of `unknown`/`destructive` while keeping mutating HTTP, exfiltration, destructive `rm`, and non-session `/tmp` writes gated.
  - Pretty-print valid spilled JSON observations in `.rax/runs/<runId>/obs/` (2 MB size guard), unwrap `http-get` `{status, statusText, body}` envelopes consistently in `recall` (`array`, `filter`, `aggregate`), and cap `recall` `in-entry-search` match snippets to `<= 500` chars centered around the match.
- **Cortex (`@reactive-agents/cortex`)**:
  - Promote `http-get` onto the Turn-0 active tool surface when a prompt contains a URL (`https?://`) or clear HTTP/API fetch intent while keeping Turn 0 lean (`<= 9` tools).
  - Omit `activate-skill` from Turn 0 when 0 skills are available in the workspace (including short-horizon chats with `cortexOps` deferred).
  - Forward session `rax-scratch` roots into `ShellExecuteConfig.workspaceRoots` so `auto` posture executes compound `curl -o /tmp/...` + read-only inspection with `effect: "write"` without pausing for `awaiting-approval`.
