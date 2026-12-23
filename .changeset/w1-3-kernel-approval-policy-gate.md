---
"@reactive-agents/reasoning": patch
---

The kernel approval gate now consults `ToolPolicyGate` (budget-neutral `inspect`) as its decision authority. A policy `deny` refuses before any approval pause, a policy `require-approval` (exact rule, glob rule or `effects` rule) triggers approval on otherwise ungated tools, and outcomes carry the verdict source, effect and reason. Tool-definition `requiresApproval` and shell `approvalCommands` feed in as inputs. No behavior change without a `ToolPolicyGate`.
