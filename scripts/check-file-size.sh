#!/usr/bin/env bash
# Quality program — file-size ratchet gate (GH #259).
#
# The regrowth disease, three times proven: reactive-agent.ts, builder.ts and
# think.ts each REBLOATED (+226 / +267 / +310 LOC in ~4 weeks) after their
# previous trims, because "never re-monolith" lived only in prose. This gate
# ends the disease: every file in the ledger is pinned at a LOC ceiling, and
# the ledger may only shrink. A file that grows past its ceiling FAILS. A file
# that SHRINKS below its ceiling also FAILS until the ceiling is edited down —
# the same deliberate-ledger law as check-orphans.sh, so a completed
# decomposition always shows up as a visible, reviewable baseline edit.
#
# A new file at/above 1000 LOC under a package's src/ that is not in the ledger
# FAILS (new giants are forbidden at birth). Test files are exempt (they grow
# legitimately). The scan is SCAN-EMPTY-guarded: zero scanned files is a
# failure, never a vacuous green.
#
# Pinned extra: dispatch-think-response.ts (769 LOC — 800 → 769 on 2026-11-03,
# resolver call moved to the assistant-turn boundary; largest file in the think
# pipeline, next split candidate per the 2026-10-22 audit) sits BELOW the 1000
# bar deliberately — its ceiling exists to hold it there.
#
# Type-declaration entries (builder/types.ts, llm-provider/types.ts,
# runtime-types.ts, runtime/types.ts): ceiling-only; decomposition not required.
#
# Usage: bash scripts/check-file-size.sh [SCAN_DIR]
#   SCAN_DIR  tree root holding package dirs (default: <repo>/packages).
#             The mutation test points it at a /tmp fixture tree.
#
# Rides the auto-globbed CI lane (ci.yml runs every scripts/check-*.sh;
# packages/reasoning/tests/enforcement-scripts.test.ts discovers it, and
# packages/reasoning/tests/enforcement-scripts-file-size.test.ts pins it
# red-on-cut). Baseline captured 2026-10-22 (wc -l, *.ts under */src, non-test).

set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCAN_DIR="${1:-$ROOT/packages}"
GIANT_BAR=1000

# path-relative-to-SCAN_DIR : ceiling. RATCHET: values may only SHRINK, and
# entries may only be removed by deliberate edit. Keep NO '#' characters inside
# the array literal — the mutation test patches this block by regex.
#
# Ledger edit history:
#   2026-11-04 ratchet shrink (runtime-warden, GH #267):
#     - runtime/src/runtime.ts 1549->1194 (-355; buildToolsLayer, fallback LLM
#       cascade, memory layer, logger tap, gateway layer moved verbatim to
#       runtime-tools-layer / runtime-llm-fallback / runtime-memory-layer /
#       runtime-logger-tap-layer / runtime-gateway-layer .ts)
#   2026-10-29 (conversation-level to-do carry) ratchet shrink:
#     - runtime/src/chat/engine.ts 711->701 (nextSessionId moved verbatim to
#       chat/session-id.ts, -22; to-do carry +12)
#   2026-10-28 (todo guidance, ablation ruling V5) attributed raises, opt-in
#   checklistGuidance threaded builder -> kernel; follow-up: carry it on
#   RunEnvelope to drop the per-strategy sites:
#     - reasoning/src/strategies/plan-execute.ts 986->987 (+1)
#     - runtime/src/runtime.ts 1557->1558 (+1)
#     - reasoning/src/strategies/reflexion.ts 1206->1209 (+3)
#     - reasoning/src/strategies/tree-of-thought.ts 1110->1113 (+3)
#     - runtime/src/runtime-types.ts 1080->1083 (+3)
#     - runtime/src/types.ts 1048->1051 (+3)
#   2026-10-24 (introspective-loop Sprint A) attributed raises:
#     - runtime/src/builder.ts 2222->2224 (+2, maxIterationsExplicit plumbing, I2)
#     - runtime/src/runtime.ts 1540->1559 (+19, explicit-cap resolution seam, I2)
#     - tools/src/skills/shell-execution.ts 1053->1081 (+28, denial-as-failure
#       arms + actionable hint text, I7/I9)
#     Feature additions to the explicit-cap + denial-as-failure contract; the
#     next decomposition pass should fold the new runtime.ts helper into a
#     submodule and split shell-execution.ts denial arms into a helper.
#   2026-10-22 capture at 23 sites + dispatch-think-response (initial).
#   2026-10-23 (d) arbitrator.ts 1970->850: SHRINK by program Task 7 (kernel-
#            warden, GH #220, PR #275): 10 verbatim decide/* modules +
#            re-export shim (all 31 export names resolve unchanged); every
#            script-anchored region (sole termination authority, grounding-
#            redirect budget, applyPostConditionGate, exit-success literal)
#            stayed inline per the anchor audit - single-termination-owner
#            invariant untouched.
#   2026-10-22 (c) reactive-agent.ts 2340->2344: +6 structural cost of the D1
#            bridge family pattern (shared runFacadeEffect module + delegate
#            boundary docs, GH PR #274). Deliberate attributed raise; families
#            2-4 reuse the shared helper so the per-family shell cost is one
#   2026-11-03 execution-engine.ts 984->983: kernelIteration delegate wiring (-1 net,
#            collapsed one spread; logic lives in engine/finalize/result-verification.ts).
#            import line, not another 25-line bridge copy.
#   2026-10-22 (b) execution-engine.ts 1976->991: SHRINK by program Task 4
#            decomposition (runtime-warden, 11 verbatim engine/execute-* modules).

#   2026-10-22 reactive-agent.ts 2338->2340 (+2, #262 run_effects wiring
#            07a3649db) and act.ts 1235->1267 (+32, #262 durable effect
#            recording 08458a4f3): feature additions landed the same week the
#            gate shipped; attributed deliberate raises, not regressions.
#   2026-10-23 (e) runner.ts 1903->953 AND iterate-pass.ts 1896->1266: SHRINK
#            by program Task 9 (kernel-warden, GH #222): 14 verbatim kernel/loop/*
#            seam modules; main-loop spine, control-plane/termination seams,
#            counter write-backs, policy-compile and the run-assessment-pinned
#            blocks stayed inline per the anchor audit; every export name still
#            resolves from its original file (re-export shims). Adapter lines
#            (10x loop-control break/continue -> returned flags) documented in
#            the upward report.
#   2026-10-28 runner.ts 953->951: SHRINK by plan-and-goal-primitives Task 4
#            (kernel-warden): global _todo reset deleted; legacy-todo migrate
#            call + restored-ledger publish added.
#   2026-11-03 iterate-pass.ts 1315->1297: SHRINK by Plan 8 item 3 exit gate
#            (kernel-warden): low-delta / switching-exhausted / oracle-forced
#            terminate() blocks became one-line proposals to kernel/loop/exit-gate.ts.
#            runner.ts stays 944 (cap-proposal delegate line offset by a comment trim).
# 2026-11-04 runner.ts 944->927: D9 writing-tools resolution extracted to
#            kernel/contract/strategy-contract.ts.
# 2026-12-02 llm-provider local.ts 1139->1127 and types.ts 978->960: SHRINK by ollama
#   timings/keep_alive (usage shaping deduped into providers/ollama-call-facts.ts; ResolvedParams
#   cluster moved to provider-transparency.ts).
# 2026-12-10 llm-provider types.ts 960->961: GROWTH by one line, the "bedrock" LLMProviderType literal (#305); the provider itself lives in providers/bedrock*.ts.
# 2026-12-02 llm-provider local.ts 1127->1078: SHRINK by thinking-off leak fix (logprob mapping and resolvedParams moved to ollama-call-facts.ts; leaked-reasoning split in thinking/leaked-reasoning.ts).
# 2026-11-10 llm-provider/src/providers/local.ts 1150->1149: SHRINK by token-split honesty
#            (provider-warden): absent Ollama prompt/eval counts are undefined, not ?? 0.
# 2026-11-06 tools/src/mcp/mcp-client.ts 1125->1120: SHRINK by Plan 9 Phase 4 stage E;
#            MCP call-result mapping moved to mcp/mcp-result.ts (typed parts).
# 2026-11-12 tools/src/mcp/mcp-client.ts 1120->1117: SHRINK by read-only marking;
#            toolSchemas mapping moved to mcp/read-only-classification.ts.
# 2026-11-05 benchmarks/src/runner.ts 1599->984: SHRINK by GH #268 decomposition;
#            single-cell execution moved verbatim to run-internal.ts, result
#            aggregation to aggregate.ts, ALL_TASKS to all-tasks.ts (re-exported).
# 2026-11-05 runner.ts 927->859: SHRINK by Plan 9 Phase 2 one terminal path; the
#            post-loop fences + §7.9-§9 steps moved to kernel/loop/terminal-pipeline.ts.
#            reflexion.ts 989->988: unused decideSynthesisInput import dropped.
# 2026-11-04 plan-execute.ts 987->966: D9 grounded-terminal gate moved to
#            kernel/loop/strategy-exit-gate.ts; status cap folded into the shared rule.
# 2026-11-04 reflexion.ts 1209->1198: D9 delivery spine uses the shared judge.
# 2026-11-04 plan-execute.ts 966->951: D9 P7 plan checklist in plan-execute/plan-checklist.ts;
#            stale extracted-helper pointer comments condensed.
# 2026-11-04 tree-of-thought.ts 1113->906: strategy run substrate S1; spend,
#            pause and kernel-terminal relay moved to strategies/substrate/strategy-run.ts.
# 2026-11-04 reflexion.ts 1198->989: substrate S1b; pause, spend, ledger, envelope
#            cap and the claim rule moved to the substrate. Kept pinned below the bar.
# 2026-11-05 execution-engine.ts 983->973: ToolDefinition -> kernel ToolSchema projection
#            extracted to toKernelToolSchema (setup/tool-schemas.ts), now carries riskLevel.
# 2026-11-05 plan-execute.ts 950->875: substrate S2; ledger, pause, spend, envelope
#            join and the terminal cap/claim/relay moved to strategies/substrate/strategy-run.ts.
# 2026-11-05 plan-execute.ts 875->836: S4b reflect phase (with its deterministic
#            skip) extracted to plan-execute/reflect.ts.
# 2026-11-05 plan-execute.ts 836->833: plan-repair calls merged under one comment.
# 2026-11-05 reactive-agent.ts 2077->2073: runDurable binds its run state through
#            the run entry's runState (Plan 9 1R stage 2), not five Effect.locally.
# 2026-11-05 plan-execute.ts 833->832: StrategyEnd carries delivery directly.
# 2026-11-05 dispatch-think-response.ts 769->698: Plan 9 2b; model answers are exit
#            proposals via decide/model-exit-proposal.ts, auto-promote preconditions cut.
# 2026-11-05 execution-engine.ts 973->969: auto per-tool call budget
#            (buildAutoMaxCallsPerTool, minCalls+2) deleted with its wiring.
# 2026-11-05 dispatch-think-response.ts 698->681: tool-gate calls + refusal recording
#            moved to decide/tool-call-refusals.ts (refused calls are now visible).
# 2026-11-05 act.ts 1193->1174: Plan 9 2b follow-up; the final-answer tool is a model
#            exit proposal via decide/model-exit-proposal.ts (direct Arbitrator call cut).
# 2026-11-06 simplicity audit 2: arbitrator.ts 850->831 (intent->terminatedBy mapping
#            moved to decide/intent-terminated-by.ts, shared with the exit gate);
#            act.ts 1174->1136 (blockedCallSteps + one missing-required closure);
#            dispatch-think-response.ts 681->653 (guard takes the turn's gated result);
#            kernel-state.ts 1473->1474 (+1: NO_TOOL_EVIDENCE imported from its owner,
#            the tool-evidence-state.ts re-export deleted; ratified in the mission brief).
# 2026-11-06 withTools maxCallsPerTool: runtime.ts 1194->1151 (twin contextProfile blocks moved verbatim to context-profile-engine-field.ts; +2 for the new field).
# 2026-11-06 sub-agent maxCallsPerTool: builder.ts 2224->2209 (withAgentTool inline agent type replaced by AgentToolOptions['agent']).
# 2026-11-06 withTools workspace: reactive-agent.ts 2073->2069, execution-engine.ts 969->960 (executeStream's inline options types replaced by ExecuteStreamFn from engine/execute-stream.ts).
# 2026-11-06 shell-execution.ts 1081->1029: host spawn + env moved verbatim to skills/shell-host-process.ts (workspace cwd gets a scratch HOME).
# 2026-11-06 shell-execution.ts 1029->994: static tool definition replaced by config-built shellExecuteToolFor in skills/shell-execute-definition.ts.
# 2026-11-10 shell-execution.ts 994->984: output truncation moved to capShellOutput (skills/shell-host-process.ts); +inheritGitConfig delegate wiring for the scoped shell.
# 2026-11-05 iterate-pass.ts 1297->1057: Plan 9 Phase 4 stage 1; the pass is the KERNEL_TURN_OPERATIONS list, unanchored groups moved verbatim to kernel/loop/turn-operations.ts.
# 2026-11-05 iterate-pass.ts 1057->263: Plan 9 Phase 4 stage 2; the nine script-anchored operations moved to kernel/loop/turn-guard-operations.ts (gate scripts follow); every run end proposes to the exit gate.
# 2026-11-06 chat/durable workspace + run evidence: reactive-agent.ts 2069->2049 (chat engines' runTask/runStreamTask closures replaced by chat-capabilities adapters), chat/engine.ts 679->677, builder/types.ts 1344->1341 (status JSDoc condensed).
# 2026-11-06 plan-fanout-split: plan-execute.ts 832->828 (the three plan-repair calls moved to repairGeneratedPlan in plan-execute/plan-enforcement.ts, which also runs the fan-out split).
# 2026-11-06 one guidance channel (Plan 9 Phase 4 stage 3): kernel-state.ts 1474->1445 (PendingGuidance moved to kernel/state/guidance-channel.ts), arbitrator.ts 831->823, act.ts 1136->1134, dispatch-think-response.ts 653->649 (raw guidance records replaced by channel producer calls).
# 2026-11-06 typed parts stage C (Plan 9 Phase 4): llm-provider types.ts 1239->1035 (content-block cluster moved to content-blocks.ts, derived from core parts), local.ts 1410->1334 (toOllamaMessages moved to providers/ollama-messages.ts).
# 2026-11-06 structured thinking cap: local.ts 1334->1201 (thinking cluster moved verbatim to providers/ollama-thinking.ts; completeStructured defaults think off).
# 2026-11-06 structured attempt reports: local.ts 1201->1182 (Ollama structured attempt shaping moved to providers/ollama-structured-attempt.ts).
# 2026-11-06 structured-call report: plan-execute.ts 828->821 (planner + rationale-retry spend estimates replaced by structuredCallSpend in structured-output/pipeline.ts).
# 2026-11-06 RI controller census cleanup: runner.ts 859->848 (profileMaxTokens seed deleted with the write-only verbosity detector), kernel-state.ts 1445->1378 (dead dispatchedTemperature / pendingCompressionRecommendation / profileMaxTokens / lastIterationTokens fields), tree-of-thought.ts 906->904 (dead contextPressure / currentTemperature controller inputs).
# 2026-11-06 unavailable-tool hint (surface-hiding fix A): dispatch-think-response.ts 649->577 (standard thinking handler moved verbatim to reason/continue-thinking.ts).
# 2026-12-09 maxIterationsOf accessor: dispatch-think-response.ts 577->575 (iterationsRemaining folded to one line).
# 2026-11-06 discover-tools task appendix: reflexion.ts 988->987 (task threaded to the capability resolver; seedCritiques ternary fits one line).
# 2026-11-19 kernel-state.ts 1292->1287: KernelInput.calibration JSDoc condensed to pay for calibrationMode ("auto"|"skip" -> selectAdapter 4th arg).
# 2026-11-19 runner.ts 848->839: calibration profile-override merge moved to kernel/loop/runner-profile-overrides.ts (now traced as profile-overrides-applied).
# 2026-11-06 toolChoice "required": llm-provider types.ts 1035->987 (ToolDefinition/ToolCall moved verbatim to tool-protocol.ts with the new ToolChoice), local.ts 1182->1150 (Ollama tool wire moved verbatim to providers/ollama-tools.ts, forced-call mapping added there).
# 2026-11-06 one parameter projection: act.ts 1134->1127 (heal map passes tool schemas whole; the hand-written parameter field picks are gone).
# 2026-11-06 act-or-answer auto: kernel-state.ts 1378->1355 (KernelEntropyMeta / ControllerDecisionLike moved verbatim to kernel/state/kernel-entropy-meta.ts; +1 actOrAnswerTally meta field).
# 2026-11-06 skills workspace discovery: runtime.ts 1151->1114 (RI + skills layer block moved to runtime-skills-layer.ts), builder.ts 2209->2204, execution-engine.ts 960->959, runtime-types.ts 1083->1073 (withSkills paths no longer required; per-run skill resolution in engine/bootstrap/skill-resolve.ts).
# 2026-11-08 reasoning-token breakdown: llm-provider types.ts 987->978 (duplicate JSDoc above TokenUsageSchema removed; +1 optional `reasoningTokens` field, a subset of outputTokens).
# 2026-11-10 shell-execution.ts 984->983: git block-list rules moved to skills/shell-git-guard.ts (+upload-pack/receive-pack/exec/clone -u/exec-path= refusals).
# 2026-11-10 shell-execution.ts 983->874: command catalog (allow-list, opt-ins, capability map, resolveCommandAccess) moved to skills/shell-command-catalog.ts and exported from the tools index.
# 2026-11-10 ChatTurn failed flag: chat/engine.ts 677->673 (#publishTurns takes the AssistantTurn whole; signature on one line), execution-engine.ts 959->958 (unread outputForSuccess dropped from the result-assembly call).
# 2026-11-10 harness-text leftovers: kernel-state.ts 1355->1299 (ReActKernelResult moved verbatim to kernel/state/react-kernel-result.ts, +error field there), plan-execute.ts 821->817 (last-step fallback deleted: no step note ships as output; unanswered-plan cause rides error).
# 2026-11-10 runtime abstained status: execution-engine.ts 958->955 (empty-output "Completed: ..." note deleted; empty output with landed deliverables stays empty).
# 2026-11-10 AgentResult.outcome: builder/types.ts 1341->1063 (AgentResult + AgentResultMetadata moved verbatim to builder/agent-result.ts, re-exported; AgentOutcome added there).
# 2026-11-10 tool-result pairing: act.ts 1127->1124 (end-of-round scratchpad sync moved to act/scratchpad-sync.ts; it now merges kernel writes, which a tool's Ref replacement used to drop).
# 2026-11-11 git/gh preset read-only: shell-execution.ts 874->841 (splitCommandSegments moved verbatim to skills/shell-command-segments.ts; +gitReadOnly field and delegate check to skills/shell-git-readonly.ts).
# 2026-11-11 shell approval rules: shell-execution.ts 841->839 (gitReadOnly field moved to ShellGitReadOnlyConfig in skills/shell-git-readonly.ts, which ShellExecuteConfig extends; +approvalCommands there).
# 2026-11-12 sed/awk escape guard: shell-execution.ts 839->838 (awk/sed block rules moved to skills/shell-program-guard.ts; +1-line parsed-program denial step).
# 2026-11-17 shell-execution.ts 833->571: input checks (sanitize, allow/block-list, expansion, script, git, path) moved verbatim to skills/shell-input-denial.ts (checkShellInput) so tool preflight and the handler share one policy.
# 2026-11-12 shell-execution.ts 838->833: catch arm replaced by toToolError (same message/toolName/cause); mcp-client.ts 1117->1116: errorMessage replaces the message-or-String idiom (+1 import, -2 collapsed).
# 2026-11-20 mcp-client.ts 1116->1111: connect's MCPConnectionError construction moved to mcp/connection-failure.ts (toMCPConnectionError adds typed status/reason).
# 2026-12-13 mcp-client.ts 1111->1096: MCP v2 client construction moved to mcp/client-factory.ts and duplicate AuthorizationCodeProviderHandle replaced by AuthorizationCodeProviderExtra.
# 2026-11-11 stop mid-loop: reactive-agent.ts 2049->2029 (emitAgentTerminated moved verbatim to agent/run-contract.ts publishAgentTerminated; run() arms armAbortTerminal so AgentTerminated lands before terminate() resolves).
# 2026-11-11 approval command rules: runtime.ts 1114->1106 (light-runtime approval policy literal replaced by configureApprovalPolicy in builder/build-effect/approval-autofeed.ts, shared with runtime-construction).
# 2026-11-11 independent debrief + sub-agent parameters: builder.ts 2204->2200 (withDebrief delegate added; withoutMemory/withLearning JSDoc condensed), runtime.ts 1106->1105 (debrief store layer in runtime-memory-layer.ts; mergeAll comment condensed), runtime-types.ts 1073->1071, types.ts 1051->1049 (new `debrief` field; neighbouring JSDoc condensed); builder/types.ts unchanged at 1063 (agent.parameters JSDoc rewritten in place).
# 2026-11-11 sub-agent memoryAgentId: runtime-types.ts 1071->1065 (agentDisplayName JSDoc condensed; +memoryAgentId field; runtime.ts unchanged at 1105, in-place edits).
# 2026-11-11 skill control API: reactive-agent.ts 2029->2025 (skills delegates condensed to one-line JSDoc, full JSDoc lives in agent/skills-facade.ts; +rollbackSkill/setSkillMode delegates).
# 2026-11-11 budget event: arbitrator.ts 823->797 (run-meter-aware BudgetSignal derivation moved to decide/budget-signal.ts budgetSignalOfState, shared with the terminal BudgetExhausted publish).
# 2026-12-09 TerminalExtraMeta: arbitrator.ts 796->794 (typed extraMeta replaces the evaluator typeof/cast).
# 2026-11-15 typed current turn: arbitrator.ts 797->796 (+currentTurnText forwarding into the deriveConditions fallback, offset by folding the 2-line `conditions` binding to one line).
# 2026-11-11 ollama cloud auth: llm-provider local.ts 1149->1139 (endpoint/key/header resolution delegated to ollama-endpoint.ts resolveOllamaTarget).
# 2026-11-12 gateway inbound queue: builder/types.ts 1063->1062 (+GatewayOptions.queue field; persistMemoryAcrossRuns JSDoc condensed).
# 2026-11-12 agent.schedules(): reactive-agent.ts 2017->2016 (schedules() delegate to agent/schedules-facade.ts added; gatewayStatus example JSDoc condensed).
# 2026-11-11 multimodal task input: reactive-agent.ts 2025->2017 (withHistoryBlock moved to agent/history-block.ts, widened to TaskInput; run()/runStream() preflight modality check +4), chat/engine.ts 673->670 (turn/streamTurn take TaskInput; one JSDoc condensed).
# 2026-11-11 live ask-user rail: act.ts 1124->1098 (request_user_input handling moved to act/user-interaction.ts handleUserInteraction, which also answers inline via RunEnvelope.rails.askUser; the pause terminate() stays in act.ts).
# 2026-11-17 approval preflight: act.ts 1098->1097 (detach gate find() moved to act/approval-gate.ts firstDetachGatedCall, which skips tool-preflight-refused calls).
# 2026-11-18 before-act boundary: act.ts 1097->1066 (the per-call and post-round before-act hook fires replaced by one act/before-act-gate.ts call that runs before any call of the round; the batch path fired its hook after its tools ran).
# 2026-12-24 detach pre-judge: act.ts 1005->991 (detach gate and pause move to act/detach-gate.ts gateDetachRound/pauseForApproval, which also asks preJudge before pausing).
# 2026-11-18 round-close hooks: act.ts 1066->1025 (after-act / before-observe / after-observe fires moved to act/round-hooks.ts closeRound, which hands each hook the merged round state instead of the act-entry state).
# 2026-11-12 channelStatus(): reactive-agent.ts 2016->2012 (+channelStatus delegate and import; gatewayStatus JSDoc condensed to one line).
# 2026-11-12 event-bus.ts 224->188 (handler isolation moved to core/src/services/event-handler-isolation.ts). Keep '#' out of the SIZE_BASELINE array: the fixture test's patch regex stops at the first '#'.
# 2026-11-13 benchmarks/src/runner.ts 964->963 (run end-status spread through runEndStatusField).
# 2026-11-19 benchmarks/src/runner.ts 963->937 (buildSummary moved to benchmarks/src/summary.ts with the costComplete cost-completeness rollup)
# 2026-11-12 structured questions: reactive-agent.ts 2012->2002 (listPendingInteractions inline row type replaced by the shared PendingInteraction from agent/durable-facade.ts).
# 2026-11-13 loop guidance: kernel-state.ts 1299->1292 (LoopDetectionConfig moved verbatim to kernel/state/loop-detection-config.ts, +guidanceCycles field there).
# 2026-11-12 chat routes by capability: reactive-agent.ts 2002->1987 (three pre-resolved useTools sites + _resolveUseTools replaced by one toolIntent capability per ChatEngine, makeChatToolIntent in agent/chat-capabilities.ts), chat/engine.ts 670->669 (routing JSDoc condensed, toolIntent port added).
# 2026-11-14 chat run-context isolation: reactive-agent.ts 1987->1973 (three chat engines' contextSummary closures carry static taskContext only, no agent-level _lastDebrief/_lastRunObservations), chat/engine.ts 669->663 (tool path sends the raw input; prior-run context now per-session via chat/last-run-context.ts).
# 2026-11-15 chat session mode: chat/engine.ts 663->661 (session mode()/setMode() + mode option added; turn/streamTurn/ctor JSDoc condensed to pay for them). reactive-agent.ts stays 1973 (mode + typed currentTurn wired on existing lines).
# 2026-11-15 ChatModeChanged: chat/engine.ts 661->656 (publishMode port + setMode announce added; setMode one line, two engine-private JSDoc blocks condensed). reactive-agent.ts stays 1973 (publishMode wired on an existing line).
# 2026-11-16 plan/execute primitives: reactive-agent.ts 1973->1972, chat/engine.ts 656->655 (plan()/execute()/setTodo added, paid for by condensed JSDoc/bodies).
# 2026-11-16 plan follow-ups: chat/engine.ts 655->654 (buffered-turn to-do carry + step events + id getter added; #loaded JSDoc condensed to one line).
# 2026-11-16 plan input: plan-execute.ts 817->782 (planner call moved to strategies/planning/input-plan.ts obtainPlan, which also adopts a caller-supplied plan).
# 2026-11-17 plan-only mode: plan-execute.ts 781->735 (rationale coax moved verbatim to plan-execute/rationale-coax.ts; planOnly early return added).
# 2026-11-16 plan producer substrate: plan-execute.ts 782->781 (local tool-summary mapping deleted; planner context, unrun-step redirect and result plan wired through shared policy modules).
# 2026-11-17 durable interrupt/resume: reactive-agent.ts 1972->1901 (runDurable body moved verbatim to agent/run-durable.ts, which also carries the interrupt + live-registry wiring; pauseRun/stopRun/activeRunIds delegates added).
# 2026-11-17 quiet first-run output: execution-engine.ts 955->944 (status-mode rule moved to engine/execute-obs-wiring.ts resolveStatusMode, which also turns it off at "minimal" verbosity).
# 2026-11-18 phase-keyed hook types: runtime/src/types.ts 1048->1016 (LifecycleHook moved to lifecycle-hook-types.ts as a phase-discriminated union; types.ts re-exports it).
# 2026-11-19 act guard refusals: act.ts 1025->1005 (the single-call and batch guard-refusal blocks moved to act/guard-refusal.ts refuseGuardedCall, which also emits one guard-fired event per refusal; H3 F4).
# 2026-11-18 audit G3/G4: reflexion.ts 987->975 (bespoke empty-generate synthesis replaced by finalize.ts enforceQualityGate force; superseded-pass cap moved to substrate standingEnvelopes).
# 2026-11-19 QA N4: reflexion.ts 975->849 (completed-actions list, critique evidence and side-effect block list moved to strategies/reflexion/completed-actions.ts; one toolCallId pairing, refused calls read as not run).
# 2026-11-30 agent.serveMCP(): reactive-agent.ts 1901->1847 (serveA2A body moved verbatim to agent/serve-facade.ts, which also carries serveMCP; decline wording shared via agent/decline-message.ts).
# 2026-11-30 serveMCP stdio transport: reactive-agent.ts 1847->1844 (serveMCP overloads added for { transport: 'stdio' }, paid for by a condensed JSDoc; executor shared via agent/serve-facade.ts mcpExecutor).
# 2026-12-23 shell-execution.ts 565->535: resolveCommandDirectories moved verbatim to skills/shell-host-programs.ts (+3-line classifier PATH/grant wiring).
# 2026-11-30 N5 shell hints one source: shell-execution.ts 571->565 (BlockedCommandRule moved to skills/shell-input-denial.ts with blockedRuleMessage; find -exec hint names xargs only when granted).
# 2026-12-01 all-tools-called exit deleted: kernel-state.ts 1287->1282 (exitOnAllToolsCalled removed from KernelInput and KernelRunOptions; tool coverage is not evidence a plan step is done).
# 2026-12-01 run control on the stream: reactive-agent.ts 1844->1834 (both StreamCancelled yields moved to agent/stream-pump.ts streamCancelledTail, which also yields the terminate's RunControlRequested/Applied first).
# 2026-12-02 explicit stall threshold: kernel-state.ts 1282->1257 (StallPolicy + DEFAULT_STALL_POLICY moved to kernel/state/stall-policy.ts, which adds stallThreshold and stallThresholdInForce).
# 2026-12-07 llm-provider local.ts 1078->1072: SHRINK by proxy support (Ollama signal-fetch wrapper moved to providers/proxy-fetch.ts ollamaSdkFetch).
# 2026-12-10 llm-provider local.ts 1072->1069: SHRINK by local-provider cache reset seam (inlineProbeCache moved to providers/ollama-thinking.ts beside _resetLocalProviderCachesForTesting).
# 2026-12-08 strict cost ceiling: kernel-state.ts 1257->1249 (three inline budget-limit shapes replaced by the shared RunBudgetLimits type, which gains `strict`; +1 strictBudgetRefusal meta field).
# 2026-12-07 sub-agent model and tool policy: builder.ts 2194->2192 (withDynamicSubAgents options typed as the shared DynamicSubAgentOptions instead of an inline shape).
# 2026-12-08 strict cost ceiling (runtime): types.ts 1016->1015 (budgetLimits JSDoc condensed; +1 `strict` schema field), runtime-types.ts 1065->1064 (EventBus JSDoc condensed; +2 light-runtime fields); builder.ts, runtime.ts unchanged (comments condensed to offset the new field/layer/options).
# 2026-12-09 comment-only deletion pass (kernel/loop): runner.ts 839->796, iterate-pass.ts 263->235.
# 2026-12-12 resolve #321 (revert iterateUntil prototype): reflexion.ts 849->821.
# 2026-12-17 withModel cacheSystemPrompt: runtime/src/types.ts 1015->1013 (two JSDoc headers condensed; +1 ModelParamsSchema field).
# 2026-12-20 Phase 7A.3: tree-of-thought.ts 904->849 (shared scoreOuterPass RI observer with BFS parity flags), plan-execute.ts 735->733 (unified RunScope spend), reflexion.ts 821->819 (ledger-backed completed-actions).
# 2026-12-20 Train 8 Slice 1: runtime.ts 1100->1094 (light profile fixed overrides moved to runtime-profile.ts).
# 2026-12-22 withCostTracking store: builder/types.ts 1061->1060 (CostTrackingOptions example JSDoc condensed; +store field).
# 2026-12-28 Catalyst 2 Wave B-1: execution-engine.ts 944->942 (2 dead imports removed), runner.ts 796->770 and kernel-state.ts 1249->1246 (deleted loop-guidance and heuristic-guard wiring).
# 2026-12-29 chat history unify (wave 2c): reactive-agent.ts 1834->1832 (withHistoryBlock wiring deleted; chat history seeds as structured sessionMessages).
# 2026-12-29 Path C wave 3a: runner.ts 770->768, iterate-pass.ts 235->230, kernel-state.ts 1246->1244 (six harness levers and auto strategy switch deleted).
# 2027-01-02 exact tool results: kernel-state.ts 1244->1237, act.ts 991->986 (result previews, the key-facts rewrite and observation masking deleted).
SIZE_BASELINE=(
  "runtime/src/reactive-agent.ts:1832"
  "runtime/src/chat/engine.ts:654"
  "runtime/src/builder.ts:2192"
  "runtime/src/execution-engine.ts:942"
  "reasoning/src/kernel/capabilities/decide/arbitrator.ts:794"
  "reasoning/src/kernel/loop/runner.ts:768"
  "reasoning/src/kernel/loop/iterate-pass.ts:230"
  "reasoning/src/strategies/plan-execute.ts:733"
  "benchmarks/src/runner.ts:937"
  "core/src/services/event-bus.ts:188"
  "runtime/src/runtime.ts:1094"
  "benchmarks/src/tasks/real-world.ts:1481"
  "reasoning/src/kernel/state/kernel-state.ts:1237"
  "llm-provider/src/providers/local.ts:1069"
  "runtime/src/builder/types.ts:1060"
  "llm-provider/src/types.ts:961"
  "reasoning/src/kernel/capabilities/act/act.ts:986"
  "reasoning/src/strategies/reflexion.ts:819"
  "tools/src/mcp/mcp-client.ts:1096"
  "reasoning/src/strategies/tree-of-thought.ts:849"
  "runtime/src/runtime-types.ts:1063"
  "tools/src/skills/shell-execution.ts:535"
  "runtime/src/types.ts:1013"
  "observability/src/exporters/console-exporter.ts:1042"
  "reasoning/src/kernel/capabilities/reason/dispatch-think-response.ts:575"
)

# SCAN-EMPTY guard: the tree must contain what we claim to scan.
SCANNED="$(find "$SCAN_DIR" -path '*/src/*' -name '*.ts' ! -name '*.test.ts' \
  ! -name '*.spec.ts' -not -path '*/node_modules/*' -not -path '*/dist/*' \
  -not -path '*/__tests__/*' 2>/dev/null)"
if [ -z "$SCANNED" ]; then
  echo "❌ check-file-size: SCAN-EMPTY — no *.ts files under $SCAN_DIR — a guard that cannot fail is theater."
  exit 1
fi

FAIL=0

for entry in "${SIZE_BASELINE[@]}"; do
  file="${entry%:*}"
  cap="${entry##*:}"
  path="$SCAN_DIR/$file"
  if [ ! -f "$path" ]; then
    echo "❌ check-file-size: $file MISSING — baselined file no longer exists. A rename/delete is a deliberate ledger edit: update SIZE_BASELINE."
    FAIL=1
    continue
  fi
  loc=$(wc -l < "$path" | tr -d ' ')
  if [ "$loc" -gt "$cap" ]; then
    echo "❌ check-file-size: $file GREW to $loc LOC (ceiling $cap). Decompose into submodules instead — that is what agent/*, builder/* and reason/* are for."
    FAIL=1
  elif [ "$loc" -lt "$cap" ]; then
    echo "❌ check-file-size: $file shrank to $loc LOC but the ceiling is still $cap. Update the baseline to $loc (the ledger may only shrink by deliberate edit)."
    FAIL=1
  fi
done

# New-giant scan: anything >= GIANT_BAR under a src/ that the ledger does not pin.
while IFS= read -r tsfile; do
  [ -z "$tsfile" ] && continue
  rel="${tsfile#"$SCAN_DIR"/}"
  loc=$(wc -l < "$tsfile" | tr -d ' ')
  [ "$loc" -lt "$GIANT_BAR" ] && continue
  pinned=0
  for entry in "${SIZE_BASELINE[@]}"; do
    [ "${entry%:*}" = "$rel" ] && { pinned=1; break; }
  done
  if [ "$pinned" -eq 0 ]; then
    echo "❌ check-file-size: NEW GIANT $rel ($loc LOC) is not baselined. Split it into submodules, or (exception review) add a ceiling line — since v0.14 giants are born decomposed."
    FAIL=1
  fi
done <<< "$SCANNED"

if [ "$FAIL" -eq 0 ]; then
  echo "✅ check-file-size: ${#SIZE_BASELINE[@]} baselined files at ceiling; no new giants (>=${GIANT_BAR} LOC) outside the ledger."
fi
exit "$FAIL"
