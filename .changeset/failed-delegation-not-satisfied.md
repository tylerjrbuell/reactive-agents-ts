---
"@reactive-agents/reasoning": patch
---

A delegation whose child run failed no longer satisfies a required tool. The `spawn-agent` call itself completes, so the tool service reported success and the kernel booked the required step as met. A run whose answer said "the sub-agent failed" then ended as outcome success with a passing verifier verdict (GH #301). The kernel now reads the child's own `success: false` (or an all-failed `spawn-agents` batch) as a failed call, so the requirement stays unmet and the run ends abstained or failed instead.
