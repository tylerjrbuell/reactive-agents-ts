---
"@reactive-agents/tools": patch
"@reactive-agents/reasoning": patch
---

Execution Convergence Stage 3b root-cause and compliance fixes:
- Fail-closed read-only inline script classification (`python3 -c`, `python -c`, `node -e`, `bun -e`) with sandbox/session-scratch path confinement, unified SDK shell allowlist parser + bounded `sleep`, honest pipeline stderr-failure detection without breaking `| head`, and Category 1 interface removal in `@reactive-agents/tools`.
- Transient HTTP/rate-limit retry exemption in `duplicate_guard` (up to 3 fresh retries), honest failure verdicts for `all-tool-calls-failed` and unverified `stall_deliverable` / `harness_synthesis`, pinned `Environment: Date` header across midnight rollover, and removal of `tools-withheld` schema stripping in `@reactive-agents/reasoning`.
