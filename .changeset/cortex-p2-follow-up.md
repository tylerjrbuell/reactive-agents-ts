---
"@reactive-agents/cortex": patch
---

Fix #614 P2 Cortex server residuals and QA Round 12 UI status/polish items:
- Prevent `peer-message-wakeup` from appending a duplicate unprocessed turn when a runner rejects after `"woken"`.
- Validate `toolPosture` in `lab.save` via `parseToolPosture` before persisting.
- Validate and forward `minIterations` on `POST /api/runs` through `runner-service`.
- Allow `peer.send` and `peer.reply` under `read-only` posture while keeping unrelated write ops hidden and denied.
- Map `user-stop` run terminations truthfully to a `Stopped` status/pill across server outcomes and UI transcripts.
- Immediately reconcile WebSocket `entry.status` updates in `BotWorkspaceHeader` and `BotInspectorOverview`.
- Use `inline-flex` on `sidebar-bot-unread-{id}` and add `data-testid="floating-process-row"` on `.pop-row`.
