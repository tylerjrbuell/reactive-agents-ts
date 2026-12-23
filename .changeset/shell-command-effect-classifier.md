---
"@reactive-agents/tools": minor
---

Add pure `classifyShellCommand(command, grants?)` — a fail-closed shell command effect classifier returning a typed `ShellCommandClassification` (`effect`, `reason`, `matchedSegment`, `matchedRule`). Not yet wired into `shell-execute`; ships with committed adversarial and benign Safety-Guard corpora.
