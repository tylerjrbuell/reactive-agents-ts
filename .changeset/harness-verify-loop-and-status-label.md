---
"@reactive-agents/reasoning": patch
---

The harness no longer gets in the way of an agent that fixes code and then checks its work.

- Shell commands are told apart by the whole command, not its first two words. `cd /proj && npm run typecheck` and `cd /proj && npx vite build` are different work, so the second is no longer refused as a repeat.
- A shell or code check that runs again after the agent edited or wrote a file now runs, even if the earlier check failed. Re-running the same command with no edit in between is still refused.
- When the harness does refuse a shell or code command, it suggests a different command, or an edit followed by a re-run, instead of telling the agent to give its final answer.
- A repeated read after a write now runs again and returns the current content, not the result from before the write. Writes by any tool whose schema declares it writes (`effect: "write"` or `mutatesExternalState: true`) count, including MCP tools. The duplicate-fetch hint also stops pointing at results from before the write.
- While the agent's own todo list has open items, the harness no longer nudges it to give its final answer after a tool round, and it leaves the answer requirement out of the outstanding list it shows each turn. Other requirements still show, and the answer is still required before the run can finish.
- Each turn's harness text (the outstanding requirements and the `Guidance:` notes) now travels as one user-role message that opens with `[Harness status; not the user]`. Models had been reading these messages as the user speaking. The `Outstanding requirements:` and `Guidance:` sections inside keep their exact wording.
