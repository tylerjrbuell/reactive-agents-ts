---
"@reactive-agents/reasoning": patch
"@reactive-agents/reactive-intelligence": patch
---

After a tool failure the model now gets one recovery instruction per turn instead of two that could contradict each other. The kernel's recovery steer and the reactive-intelligence controller's tool-failure redirect used to write separate text into the same guidance slot: the steer usually replaced the redirect, and when both reached the model one said "stop retrying" while the other said "retry with corrected arguments". Both now hand the kernel facts about the failed call, and one rule picks the instruction:

- **Retry with corrected arguments** when the call can be fixed: its arguments were rejected, a tool policy refused it (its error names the remedy), or it is the first failure of a tool that ran.
- **Switch** when the call cannot succeed as made: it never ran, the tool keeps failing, the same tool failed twice or more in a row, or an untried route is known (named when it is).

Two more writers feed the same decision instead of adding their own line. A loop detected on one tool is a switch fact: the loop warning ("Loop detected: X repeated without progress …") leads the one recovery line, and loop guidance no longer writes its own "Try a different approach" line. A loop that is not on one tool (repeated thoughts, stale evidence) keeps its warning in a separate, non-recovery guidance line. A grounding redirect that failed tools explain also folds into the decision, so a turn never carries two "Recovery required" lines.

The controller's redirect patch is now `{ kind: "tool-recovery", tool, streak, argumentsRejected?, route? }` and carries no text; its early stop on an ignored redirect is unchanged. Each turn that sends the instruction emits one `harness-signal-injected` event with origin `tool-recovery:retry` or `tool-recovery:switch`.
