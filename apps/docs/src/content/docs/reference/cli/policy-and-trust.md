---
title: rax policy & trust
type: reference
description: Dry-run tool calls through the 7-step ToolPolicyGate lattice with rax policy check and manage scoped TrustGrants with rax trust.
topic: cli
related:
  - reference/cli
  - guides/durable-hitl
  - guides/security-hardening
---

Inspect policy decisions before a run and manage scoped `TrustGrant`s from the terminal. Part of the [CLI reference](/reference/cli/).

## `rax policy check`

Dry-run a tool call through `@reactive-agents/tools`'s 7-step `ToolPolicyGate` precedence lattice without executing the tool or mutating grant budgets.

```bash
rax policy check <tool> [--args <json>] [--posture <read-only|require-approval|edits-only|auto|answer-for-me>]
                        [--workspace <path>] [--mcp-server <name>]
                        [--trust-mode <ask|trust-hints|read-only-server|trust-all>]
                        [--annotations <json>] [--allow <csv>] [--deny <csv>] [--ask <csv>]
                        [--session <id>] [--agent <id>] [--store <path>] [--json]
```

`rax policy check` reports:

- **Deciding layer:** `Safe Floor`, `Explicit Deny`, `Explicit Ask`, `Active Allow (TrustGrant)`, `Posture Default`, `answer-for-me Judge`, or `Human DecisionGate`.
- **Outcome:** `execute` (`allow`), `pause` (`require-approval`, with structured `pauseReasonKind`), or `deny`.
- **Matched rule / grant / effect:** resolved `ToolEffect` (`read`, `write`, `destructive`, `unknown`), shell argv prefix and classifier rule for `shell-execute`, MCP server and `trustMode`, and active or expired `TrustGrant` metadata.

```bash
rax policy check shell-execute --args '{"command":"bun test"}' --posture auto
rax policy check shell-execute --args '{"command":"bun test && rm -rf /"}' --posture auto
rax policy check docs/search --annotations '{"readOnlyHint":true}' --trust-mode ask --json
```

## `rax trust`

Manage scoped `TrustGrant`s (`session`, `bot`, `workspace`, `global`) and mine safe grant suggestions from recent runs.

```bash
rax trust list [--scope <session|bot|workspace|global>] [--include-expired] [--include-revoked] [--local] [--url <url>] [--json]
rax trust add <target> [--scope <scope>] [--ttl <30m|24h|7d>] [--max-calls <n>] [--max-cost <n>] [--workspace <path>] [--ceiling <read|write>] [--local] [--json]
rax trust revoke <id> [--reason <text>] [--local] [--json]
rax trust suggest [--dir <path>] [--trace <path>] [--min-count <n>] [--limit <n>] [--scope <scope>] [--json]
```

### Subcommands

| Subcommand | Purpose |
| --- | --- |
| `rax trust list` | List active grants, optionally filtered by `--scope` or including expired/revoked grants. |
| `rax trust add <target>` | Validate `<target>` against the core `TrustTarget` schema and persist a scoped grant with optional TTL, call cap, or cost cap. |
| `rax trust revoke <id>` | Revoke an active grant by id. |
| `rax trust suggest` | Mine recent JSONL traces and `RunLedger` files for recurring safe shell subcommands and non-destructive MCP calls, printing copy-pasteable `rax trust add` commands. |

### Target validation & security boundaries

`rax trust add` validates `<target>` before any I/O and exits `2` on unsafe patterns:

- Bare interpreters and launchers (`shell:bash`, `shell:sh`, `shell:node`, `shell:bun`, `shell:python3`, `shell:sudo`, `shell:env`, `shell:xargs`, `shell:eval`, `shell:exec`) are rejected.
- Inline eval flags (`shell:python3 -c`, `shell:node -e`) and mid-command or unanchored wildcards (`shell:git *`, `mcp:*`, `*`) are rejected.
- Secret paths (`.env`, `.ssh`, `.git`, `id_rsa`, `*.pem`) are rejected.
- `rax trust suggest` applies the same schema validation and shell classifier, strictly excluding destructive commands, compound shell lines (`&&`, `||`, `;`, `|`), bare interpreters, and destructive MCP tools.

### Cortex or local store

Without `--local` or `--store`, `list`, `add`, and `revoke` probe Cortex `/api/ops` (`trust.list`, `trust.grant`, `trust.revoke`) when reachable with a token (`CORTEX_RUN_TOKEN`, `CORTEX_TOKEN`, or `~/.reactive-agents/cortex/token`). Otherwise they use the local store (`~/.reactive-agents/trust-grants.json`, or `RAX_TRUST_FILE`, mode `0600`).

See [Scoped TrustGrants & 7-Step Precedence Lattice](/guides/durable-hitl/#scoped-trustgrants--7-step-precedence-lattice) for the full security model.
