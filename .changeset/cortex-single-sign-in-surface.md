---
"@reactive-agents/cortex": patch
---

Tools Lab: a saved MCP server that needs OAuth sign-in now shows one sign-in surface, the OAuth bar. The red failed-server card no longer repeats "sign in" with a second Sign in button; Retry and Edit config stay for other failures. A timed-out, cancelled or refused sign-in reads in plain words in the bar (for example "Sign-in timed out after 5 minutes. Try again.") instead of the framework's raw error line.
