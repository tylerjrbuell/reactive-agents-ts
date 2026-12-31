/** Every `rax diagnose` subcommand, in help order. `rax --help` lists these. */
export const DIAGNOSE_SUBCOMMANDS = [
  "list",
  "replay",
  "replay-run",
  "grep",
  "diff",
  "debrief",
  "signals",
  "bot-facts",
  "cause",
  "attribute",
  "lint",
] as const;
