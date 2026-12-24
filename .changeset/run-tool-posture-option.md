---
"@reactive-agents/runtime": minor
"reactive-agents": minor
---

Add the optional `toolPosture` run option, record `modelEscalation` on `run-started.config`, and let the answer-for-me judge run before a durable pause.

`toolPosture` is an additive public option on `agent.run()`, `agent.runStream()`, `agent.plan()` / `agent.execute()`, and on chat turns and sessions (`ChatOptions`, `SessionOptions`, `session.runStream()`). Its type `ToolPosture` is the canonical `ApprovalPosture` from `@reactive-agents/tools` (`read-only`, `require-approval`, `edits-only`, `auto`, `answer-for-me`) plus `explicit`. It rides `task.metadata.context.toolPosture` like `origin` and is recorded on `run-started.config.builder.toolPosture`. It is measurement only: it does not change what the approval policy decides. A per-turn value wins over the session value. Callers that omit it, or pass an invalid value, record nothing and are byte-identical to before. `ToolPosture` is exported from `@reactive-agents/runtime` and `reactive-agents`.

`run-started.config.mechanisms.modelEscalation` now records the opted-in policy (`enabled`, target `model` and the thresholds the caller set) for a run configured with `.withReasoning({ modelEscalation })`. It is absent otherwise.

With `.withApprovalPolicy({ mode: "detach", answerForMe })` and `.withDurableRuns()`, the run envelope now hands the kernel the answer-for-me judge as `approvalPolicy.preJudge`, so the judge can settle a gated call before the run pauses for a human card. A judgment that cannot decide (red line, low confidence, timeout, no System-1 backend) returns `escalate` and the run pauses as before. Block mode and the live (non-durable) detach wait are unchanged.
