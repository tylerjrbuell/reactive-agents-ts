---
"@reactive-agents/tools": patch
---

`shell-execute` refusals no longer contradict the allowlist the call ran under. The tool description, the not-in-allowlist refusal and the block-list refusals now all read one effective allowlist.

- A `find -exec`, `-execdir` or `-ok` refusal suggests piping to `xargs` only when `xargs` is granted. Otherwise it says to list the paths first and process them in separate calls, and that a developer grants `xargs` via `additionalCommands`.
- The "Commands requiring developer opt-in" list in a refusal leaves out opt-in commands the agent was granted. Before, a granted `bun` was listed as both allowed and opt-in.
- `findBlockedReason(command, rules?, allowList?)` takes an optional allowlist (default: `DEFAULT_ALLOWED_COMMANDS`). It uses this list to decide whether to name an alternative. `BlockedCommandRule` gains an optional `alternative` field.

Two tool-call resolver fixes:

- `createToolCallResolver` is total. It returns the shared resolver for every provider and no longer throws when the provider has no native tool calling.
- The resolver's hint for an unparseable tool call no longer tells text-parse models to call the tool "natively".
