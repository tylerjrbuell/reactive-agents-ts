---
"@reactive-agents/reasoning": patch
---

Fix three ways the kernel could refuse or stall a run that was going fine, found in small-model Cortex chats (they affect any model).

- **The exit gate no longer demands a tool the model was never shown.** When a task asks for a change that names a write tool (for example "create a Notion page"), that tool and its server's lookup tools are now on the tool list in every disclosure mode, at least in compact form. Before, `disclosure: "discover"` (the default for large and frontier tiers) hid the write while the exit gate refused every answer until the write ran. If an owed tool still cannot be shipped (not permitted, over the window), the gate treats the item as advisory and says why. `discover-tools` also lists the owed tools first among its task-relevant tools.
- **Plan posture accepts the plan.** In plan posture the recorded plan is the deliverable, so a requested write (or a write call the posture blocked) is advisory and never blocks the exit.
- **Plan-mode todo edits no longer deadlock.** The per-turn cap of 3 todo edits counts only calls that changed the list. Re-sent duplicate adds no longer use up the cap. Per-item steps that differ by one word ("Research XRP market trends" vs "Research Bitcoin market trends") are no longer treated as rephrasings.
- A harness rejection recorded as tool `system` no longer counts as a failed tool call, so recovery guidance stops telling the model to "Retry system".

New trace guard events: `owed-tool-pinned` (an owed tool was added to the tool list) and `open-work-advisory` (a would-block item was made advisory, with its cause).
