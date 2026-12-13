---
"@reactive-agents/gateway": minor
"@reactive-agents/channels": minor
---

Add first-class `NO_REPLY` silent-completion support across `@reactive-agents/gateway` and `@reactive-agents/channels`:

- Export `NO_REPLY_TOKEN` (`"NO_REPLY"`), `NO_REPLY_REASON` (`"no_reply"`), `NO_REPLY_POLICY` (`"no-reply-silence"`), `isSilentOutput()`, `classifyOutput()`, `resolveSilenceConfig()`, `makeSilentCompletionEvent()`, `dispatchGatewayOutput()`, and `SilenceConfigSchema` from `@reactive-agents/gateway` (and re-export the core silence helpers from `@reactive-agents/channels`). `isSilentOutput()` matches exact trimmed sentinel tokens only and never suppresses prose that merely mentions `NO_REPLY`.
- Add `GatewayService.handleOutput()`, `GatewayConfig.silence` (opt out via `false` or `{ enabled: false }`, or customize `{ token }`), `GatewayStats.silentCompletions`, and typed `suppressed: "no_reply"` fields on `ScheduleRun`, `ScheduleRunResult`, and `ScheduleDeliveryRecord`.
- Suppress outbound delivery in `ChannelRouter`, `ChannelService`, and `deliverScheduleResult` when a turn or scheduled check returns exact `NO_REPLY`, recording `suppressed: "no_reply"` on `RouteOutcome` / `ScheduleDeliveryRecord` (and settling durable inbox rows as `done` with detail `"no_reply"`), while publishing `ProactiveActionSuppressed` (`policy: "no-reply-silence"`, `reason: "no_reply"`) and `ChannelTurnCompleted` (`ok: true, reason: "no_reply"`) on `EventBus`.
