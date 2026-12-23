---
"@reactive-agents/cli": patch
---

`rax cortex <noun> <verb>` now exits 3 with a "Requires approval" message when a verb is hidden from the token-filtered op catalog but Cortex refuses it with 401/403, instead of reporting "Unknown verb" (exit 2). Genuine typos still exit 2 with a suggestion. Id-style flags (`--id`, `--bot-id`, `--autonomic-id`, `--trigger-id`, `--reflex-id`) now map onto the op's single id property when unambiguous, and never overwrite an explicitly supplied flag.
