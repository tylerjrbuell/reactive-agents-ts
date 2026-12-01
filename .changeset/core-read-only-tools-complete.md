---
"@reactive-agents/core": patch
---

`READ_ONLY_TOOLS` now lists every non-meta built-in that `@reactive-agents/tools` declares `mutatesExternalState: false`: `crypto-price`, `request_user_input`, `scratchpad-read` and `scratchpad-write` join `file-read`, `list-directory`, `grep`, `web-search` and `http-get`. `isActionTool` returns `false` for them, so a successful price lookup or user prompt no longer counts as the change a run was asked to make. `rax-diagnose` and the opt-in action-grounding gate now report such runs as ungrounded instead of `success`.
