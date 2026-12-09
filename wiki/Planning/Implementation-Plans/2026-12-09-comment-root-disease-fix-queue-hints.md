---
type: plan
status: draft
created: 2026-12-09
tags: [comments, code-quality, appendix]
---

# Fix hints appendix (467)

Companion to [[2026-12-09-comment-root-disease-fix-queue]]. Columns: item (queue number from keyword match; `unclassified` = no match, needs human triage), file, line at pilot-base `c7c69fa00` (comment lines before deletion; use `git show c7c69fa00:<file>`), hint. Item assignment is a first pass: confirm in code before dispatch.

```tsv
item	file	line	hint
12	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	60	test pinning byte-identical prompt when tips empty
4	packages/reasoning/src/kernel/loop/runner-helpers/state-queries.ts	1	readonly KernelState param types / lint ban on writes in runner-helpers/state-queries
12	packages/runtime/src/engine/loop-stop-resume.ts	1	test pinning resume does not re-run completed tool steps; split rail vs relay paths into two named fns
7	packages/runtime/src/engine/execute-lifecycle-guard.ts	69	extract raceWithStopWatcher(body) helper so race is named in code
4	packages/runtime/src/engine/phases/agent-loop/setup/calibration.ts	58	document opt-in on CalibrationTierFlags type itself
12	packages/reasoning/src/kernel/loop/exit-gate.ts	304	trace code imports PROGRESS_DENIAL_REASON; test pins the count
10	packages/runtime/src/engine/execute-result-assembly.ts	331	JSDoc on AgentResult.evidenceDelta field
7	packages/reasoning/src/kernel/loop/runner.ts	828	named helper publishNewLedgerEntries called at both sites
5	packages/runtime/src/engine/finalize/trace-linkage.ts	37	factory returns TraceLinkage|undefined named traceLinkageIfFileExists
1	packages/reasoning/src/kernel/loop/turn-guard-operations.ts	104	check-termination-paths already gates; none
unclassified	packages/reasoning/src/kernel/loop/exit-gate.ts	462	derive flag in model-answer-bound.ts as named predicate
0	packages/runtime/src/engine/phases/memory-flush.ts	27	drop alias consts, import service classes directly
12	packages/runtime/src/engine/finalize/derive-outcome.ts	12	test pinning run()/runStream() outcome parity
11	packages/reasoning/src/kernel/loop/terminate.ts	207	name cause as sentinelCause
7	packages/runtime/src/engine/durable-resume.ts	283	one shared createRun used by run() and runStream()
11	packages/runtime/src/engine/bootstrap/skill-resolve.ts	44	rename workspaceSkipped?: true
11	packages/reasoning/src/kernel/loop/runner-helpers/tier-guards.ts	83	name oracleForcedTraceEvidence or colocate in trace module
7	packages/reasoning/src/kernel/loop/unverified-execution-claim.ts	156	extract isDeniedNonModelExit predicate
7	packages/runtime/src/engine/durable-resume.ts	50	fold into effectsUpTo(checkpointIteration) helper
12	packages/reasoning/src/kernel/loop/runner-helpers/tier-guards.ts	69	test pinning guard and lowDeltaEvidence use the same constants
11	packages/runtime/src/engine/start-run.ts	125	rename documentStoreOverride
11	packages/reasoning/src/kernel/loop/terminate.ts	180	name REASONS_WITH_SENTINEL_OUTPUT
10	packages/reasoning/src/kernel/loop/runner-helpers/deliverable.ts	61	per-field JSDoc on the interface
12	packages/runtime/src/engine/execute-killswitch-bridge.ts	1	test pinning guard started before bootstrap
5	packages/runtime/src/engine/finalize/local-learning.ts	53	discriminated union {ended:false}|{ended:true,outcome}
5	packages/runtime/src/engine/runtime-context.ts	118	Option type via serviceOption
11	packages/runtime/src/engine/run-resume.ts	38	rename continuedMaxIterations
5	packages/reasoning/src/kernel/loop/exit-gate.ts	275	return {items, canExit}
7	packages/reasoning/src/kernel/loop/iterate-run-ctl-checkpoint.ts	33	helper stopSentinelOutput
unclassified	packages/reasoning/src/kernel/loop/runner-terminal-verify-gate.ts	162	buildTerminalVerifyContext returns {content, verdict} pair
4	packages/reasoning/src/kernel/loop/exit-gate.ts	442	derive from typed outstanding item kinds
unclassified	packages/runtime/src/engine/runtime-context.ts	99	expose cancel/isCancelled accessors instead of raw Ref
4	packages/runtime/src/engine/execute-agent-started.ts	108	typed RunStartedMeasurement object
12	packages/runtime/src/engine/finalize/status-authority.ts	72	test pinning deriveFinalStatus never alters success
7	packages/runtime/src/engine/execute-stream.ts	124	one persistPause(kind) function
7	packages/reasoning/src/kernel/loop/runner-helpers/strategy-switch.ts	323	helper trustedFrameworkText() that sets trustLevel and justification
12	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	127	test pinning episodes reach prompt
0	packages/reasoning/src/kernel/loop/turn-operations.ts	364	name restorePointOnPauseOrStop
4	packages/reasoning/src/kernel/loop/output-synthesis.ts	350	named constant for threshold in validateContentCompleteness
1	packages/reasoning/src/kernel/loop/runner-helpers/strategy-switch.ts	1	check-termination-paths gate; test pinning no direct state mutation
2	packages/reasoning/src/kernel/loop/terminate.ts	59	type extraMeta as Omit<Partial<KernelMeta>,'terminatedBy'>
unclassified	packages/reasoning/src/kernel/loop/unverified-execution-claim.ts	193	tag outstanding items by kind
1	packages/reasoning/src/kernel/loop/runner-terminal-verify-gate.ts	1	check-termination-paths gate
2	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	417	shared type so compiler enforces forwarding
5	packages/runtime/src/engine/finalize/status-authority.ts	56	discriminated union on tolerated
11	packages/reasoning/src/kernel/loop/runner-post-loop-deliverable.ts	225	rename chooseShippableFallbackThought
12	packages/reasoning/src/kernel/loop/runner.ts	61	gate script asserts regions; none
4	packages/runtime/src/engine/phases/agent-loop/reasoning-post-think.ts	40	accept guardedPhase-typed callback; test pinning hooks fire only when passRanKernel false
11	packages/reasoning/src/kernel/loop/strict-call-budget.ts	48	rename rawInputTokens
4	packages/runtime/src/engine/exportable-steps.ts	47	branded RedactedSteps type; test pins identity
11	packages/runtime/src/engine/execute-run-config.ts	64	rename builder.calibrationMode
12	packages/reasoning/src/kernel/loop/open-work.ts	178	test pinning order and dedupe
7	packages/runtime/src/engine/execute-agent-started.ts	73	readRunContext(task) helper in core
12	packages/runtime/src/engine/execute-stream.ts	389	test pinning PhaseStarted emitted at density full
12	packages/reasoning/src/kernel/loop/strict-call-budget.ts	22	test pinning end-run below MIN_STRICT_OUTPUT_TOKENS
7	packages/runtime/src/engine/finalize/local-learning.ts	131	one persistSkill writing both stores
10	packages/runtime/src/engine/execute-run-config.ts	277	JSDoc on config.ollamaKeepAlive
12	packages/reasoning/src/kernel/loop/iterate-assessment-seam.ts	239	test pinning a deriving run survives
12	packages/reasoning/src/kernel/loop/turn-operations.ts	350	test pinning prefetch goes through executeToolAndObserve
4	packages/reasoning/src/kernel/loop/terminal-pipeline.ts	179	type terminal steps as emit-only vs control so the compiler enforces
5	packages/reasoning/src/kernel/loop/unverified-execution-claim.ts	175	discriminated union of resolutions plus table test
7	packages/runtime/src/engine/phases/adaptive-model-pool.ts	43	share one estimatePromptTokens function
1	packages/reasoning/src/kernel/loop/iterate-control-plane-seams.ts	1	test pinning abstain goes through exit gate
7	packages/reasoning/src/kernel/loop/runner-helpers/force-abstention.ts	21	compute in helper from state so the sum is named
5	packages/runtime/src/engine/finalize/local-learning.ts	71	discriminated union {ended:false}|{ended:true,outcome}
11	packages/reasoning/src/kernel/loop/turn-guard-operations.ts	605	use nudgeLimit constant in message; none
4	packages/runtime/src/engine/execute-calibration-record.ts	31	type used directly by event schema
unclassified	packages/reasoning/src/kernel/loop/runner.ts	339	arbitrationContextFromState reads effectiveInput directly
10	packages/reasoning/src/kernel/loop/finalize.ts	157	document on runTerminalSynthesis
unclassified	packages/runtime/src/engine/finalize/status-authority.ts	39	ordered const list of markers
11	packages/runtime/src/engine/phases/agent-loop/setup/classifier.ts	227	name step demoteUnmentionedRequired
3	packages/runtime/src/engine/execute-result-assembly.ts	226	ride the typed extension slot instead of per-field enumeration
5	packages/reasoning/src/kernel/loop/plan-budget.ts	179	return discriminated union with reason
11	packages/reasoning/src/kernel/loop/runner-helpers/loop-resolution.ts	75	name traceDetection
9	packages/runtime/src/engine/bootstrap/skill-postprocess.ts	83	Effect.try with explicit typed fallback or emitErrorSwallowed
unclassified	packages/reasoning/src/kernel/loop/runner-terminal-verify-gate.ts	374	default severity in Verifier type
3	packages/runtime/src/engine/execute-success-invariants.ts	198	test pinning run-scoped ledger read
10	packages/runtime/src/engine/finalize/derive-outcome.ts	43	JSDoc on RunPosture type
4	packages/reasoning/src/kernel/loop/react-kernel.ts	272	type TerminatedBy|string already; none
12	packages/runtime/src/engine/stream-abort-terminal.ts	36	test pinning sub-agent events ignored
5	packages/reasoning/src/kernel/loop/runner-helpers/loop-guidance.ts	67	return discriminated union
unclassified	packages/runtime/src/engine/execute-agent-started.ts	105	always set posture 'plan'|'execute'
12	packages/reasoning/src/kernel/loop/model-answer-bound.ts	44	test pinning final-answer exemption
5	packages/reasoning/src/kernel/loop/strict-call-budget.ts	50	union {kind:'unbounded'}|{kind:'limit'}
6	packages/reasoning/src/kernel/loop/strict-call-budget.ts	46	name spendLowerBound or pair {usd, complete}
4	packages/reasoning/src/kernel/loop/exit-gate.ts	259	return typed {blocking, advisory}
11	packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts	138	rename traceStallThreshold
4	packages/runtime/src/engine/execute-success-invariants.ts	60	typed readTerminatedBy(meta) in core instead of cast
5	packages/runtime/src/engine/runtime-context.ts	133	Option via serviceOption
5	packages/runtime/src/engine/finalize/extract-object.ts	45	return Result/Option instead of null
12	packages/runtime/src/engine/execute-lifecycle-guard.ts	1	lint ban on module-level state
12	packages/runtime/src/engine/phases/adaptive-model-pool.ts	1	test pinning byte-identical when gate fails
unclassified	packages/runtime/src/engine/finalize/derive-outcome.ts	175	make ctx.modelId required and drop the literal fallback
0	packages/runtime/src/engine/finalize/debrief-synthesis.ts	393	sole-caller grep; delete if only tests use it
4	packages/reasoning/src/kernel/loop/turn-operations.ts	82	readonly field
7	packages/runtime/src/engine/execute-agent-started.ts	69	named DESK_PLACEHOLDER constant shared with the generator
unclassified	packages/runtime/src/engine/stream-scope.ts	15	derive from density in constructor
3	packages/runtime/src/engine/execute-result-assembly.ts	305	ride the extension slot
4	packages/runtime/src/engine/phases/cost-route.ts	57	type run() input so modelRouting is required
7	packages/runtime/src/engine/run-envelope-config.ts	173	single source consumed by both
4	packages/reasoning/src/kernel/loop/exit-gate.ts	503	type advisory separately
12	packages/reasoning/src/kernel/loop/exit-gate.ts	342	test pinning
4	packages/runtime/src/engine/bootstrap/skill-activatable.ts	23	typed metadata accessor
4	packages/runtime/src/engine/phases/agent-loop/think-context.ts	42	type guard validating shape instead of cast
6	packages/runtime/src/engine/finalize/debrief-synthesis.ts	303	synthesisCostOf already returns complete:false; test pin
12	packages/runtime/src/engine/execute-run-config.ts	143	test pinning kept-on-truncate
12	packages/reasoning/src/kernel/loop/runner-helpers/loop-guidance.ts	51	test pin
12	packages/runtime/src/engine/util.ts	4	lint/gate on fan-in; range includes blank line 9
11	packages/runtime/src/engine/execute-result-assembly.ts	155	named resolveTokenSplit function
3	packages/runtime/src/engine/execute-result-assembly.ts	343	typed extensions slot
12	packages/reasoning/src/kernel/loop/iterate-guard-seams.ts	80	test pinning append-only
12	packages/reasoning/src/kernel/loop/runner-helpers/state-queries.ts	28	test pin
3	packages/runtime/src/engine/execute-result-assembly.ts	337	typed extensions slot
7	packages/runtime/src/engine/human-gate.ts	434	one shared type
0	packages/reasoning/src/kernel/loop/react-kernel.ts	25	repoint consumers to @reactive-agents/tools and delete the re-export
unclassified	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	414	group envelope-carried fields under one named object so absence is self-evident
11	packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts	132	rename field stallEligible
1	packages/reasoning/src/kernel/loop/runner-terminal-verify-gate.ts	522	JSDoc on finalizeDeliverableDecision plus a lint/test that no other site writes state.answer
10	packages/reasoning/src/kernel/loop/turn-operations.ts	310	move consumer list into emitKernelStateSnapshot JSDoc
12	packages/runtime/src/engine/workspace-context.ts	63	split regex into named parts or pin with table test
10	packages/runtime/src/engine/execute-stream.ts	313	document in makeThoughtProjection JSDoc
11	packages/runtime/src/engine/bootstrap/skill-resolve.ts	38	rename rootsByPrecedence
11	packages/reasoning/src/kernel/loop/runner-helpers/tier-guards.ts	73	rename lowDeltaTraceEvidence
12	packages/reasoning/src/kernel/loop/runner-helpers/force-abstention.ts	40	pin with test; drop F1 label and date
4	packages/reasoning/src/kernel/loop/runner.ts	401	make the empty case an explicit typed branch in the consumer
unclassified	packages/runtime/src/engine/execute-completion-obs.ts	51	make fallback an explicit default at the consumer or required field
7	packages/runtime/src/engine/phases/agent-loop/behavioral-contract-bridge.ts	87	one helper forbiddenToolsOf(config) used by both sites
5	packages/runtime/src/engine/execute-calibration-record.ts	34	type tiers as non-empty tuple only for resolved modes (discriminated union on mode)
9	packages/runtime/src/engine/llm-in-flight.ts	29	wrap in Effect.once and pin with test
11	packages/runtime/src/engine/execute-completion-obs.ts	135	rename/split field into requestedModel and respondedModel
unclassified	packages/reasoning/src/kernel/loop/pending-batch.ts	121	make input required where drain applies
10	packages/runtime/src/engine/execute-stream.ts	347	document on the event field itself
10	packages/reasoning/src/kernel/loop/turn-guard-operations.ts	427	document and test toolRecoveryTarget
unclassified	packages/reasoning/src/kernel/loop/unverified-execution-claim.ts	172	store claim structurally instead of munging strings
unclassified	packages/reasoning/src/kernel/loop/pending-batch.ts	71	inject probe so the function is pure
11	packages/reasoning/src/kernel/loop/terminal-pipeline.ts	96	rename runStartInput
7	packages/runtime/src/engine/execute-stream.ts	882	helper markTerminateApplied and a test pinning order
11	packages/reasoning/src/kernel/loop/runner-helpers/state-queries.ts	44	rename expandCompressedObservation
12	packages/runtime/src/engine/execute-stream.ts	570	parity test run vs runStream metadata
6	packages/runtime/src/engine/execute-result-assembly.ts	246	name the meter field runCallsInclChildren
5	packages/reasoning/src/kernel/loop/iterate-refusal-refund-seam.ts	120	return a discriminated not-applicable reason
10	packages/reasoning/src/kernel/loop/terminal-pipeline.ts	177	move to runPlanChecklistStep JSDoc
unclassified	packages/runtime/src/engine/run-resume.ts	34	split into two resume variants
unclassified	packages/runtime/src/engine/execute-run-config.ts	123	inject env as a parameter
5	packages/reasoning/src/kernel/loop/turn-operations.ts	251	discriminated union objects instead of string literals
1	packages/reasoning/src/kernel/loop/iterate-control-plane-seams.ts	217	move to actOnAbstain JSDoc
11	packages/reasoning/src/kernel/loop/runner-output-quality-gate.ts	117	name predicate sourceNeedsFormatting
11	packages/runtime/src/engine/phases/verify.ts	1	name the fallback result constant UNVERIFIED_FALLBACK
5	packages/runtime/src/engine/llm-in-flight.ts	33	Option type instead of null
11	packages/reasoning/src/kernel/loop/owed-call-retries.ts	19	rename MAX_CHANGED_ARG_RETRIES
12	packages/runtime/src/engine/finalize/failure-cause.ts	85	test pinning cause precedence
11	packages/runtime/src/engine/finalize/telemetry-emit.ts	214	rename ctx.iteration to ctx.kernelTurns
4	packages/reasoning/src/kernel/loop/exit-gate.ts	362	brand type RawEvidence
7	packages/reasoning/src/kernel/loop/runner-helpers/force-abstention.ts	33	compute from counts in the helper instead of caller boolean
12	packages/reasoning/src/kernel/loop/turn-operations.ts	143	test already pins; none
unclassified	packages/reasoning/src/kernel/loop/runner-helpers/loop-resolution.ts	95	narrow LoopResolutionOutcome to "break" | "next"
unclassified	packages/reasoning/src/kernel/loop/unverified-execution-claim.ts	90	structured claim item
10	packages/runtime/src/engine/finalize/telemetry-emit.ts	262	document on countParallelTurnsFromLog
5	packages/runtime/src/engine/finalize/debrief-synthesis.ts	320	make fallbackDebrief non-optional on this path
unclassified	packages/runtime/src/engine/workspace-context.ts	44	ordered array of [key,label] tuples
5	packages/runtime/src/engine/run-kernel-turns.ts	94	return 0 or Option
unclassified	packages/runtime/src/engine/loop-stop-resume.ts	39	derive from the stopped run's cap
4	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	325	explicit type for the fallback mode
5	packages/reasoning/src/kernel/loop/iterate-control-plane-seams.ts	36	discriminated union
5	packages/reasoning/src/kernel/loop/plan-budget.ts	85	return a tagged result
9	packages/runtime/src/engine/stream-abort-terminal.ts	32	Effect.once plus test
4	packages/runtime/src/engine/finalize/telemetry-emit.ts	171	type agentToolNames on the config instead of casting
9	packages/runtime/src/engine/steerable-runs.ts	16	Effect.once plus test
unclassified	packages/runtime/src/engine/human-gate.ts	146	add onStopRequested to RunControllerLike
7	packages/reasoning/src/kernel/loop/open-work.ts	114	derive activity key from the constant via shared helper
unclassified	packages/runtime/src/engine/phases/agent-loop/setup/tools-registry.ts	39	split fetch from emit
1	packages/reasoning/src/kernel/loop/runner-post-loop-deliverable.ts	171	lint/test ban other writers
1	packages/runtime/src/engine/bootstrap/skill-activatable.ts	25	define next to activatedSkillsXml writer
11	packages/reasoning/src/kernel/loop/runner-terminal-verify-gate.ts	463	named advisory severity branch
4	packages/runtime/src/engine/finalize/derive-outcome.ts	45	accept one config type or a resolver
7	packages/reasoning/src/kernel/loop/runner.ts	417	extract resolveEffectiveHorizon pure fn with tests
3	packages/reasoning/src/kernel/loop/plan-budget.ts	60	rename planBudgetBaseline
7	packages/reasoning/src/kernel/loop/iterate-refusal-refund-seam.ts	101	name helper isStreakBreaker
12	packages/reasoning/src/kernel/loop/pending-batch.ts	145	test pinning terminal pipeline step order
11	packages/runtime/src/engine/stream-object.ts	65	rename sawTerminal
1	packages/reasoning/src/kernel/loop/runner-helpers/loop-resolution.ts	278	document on exit-gate and drop history
4	packages/runtime/src/engine/stream-scope.ts	39	type project as scoped-event only
11	packages/reasoning/src/kernel/loop/runner.ts	615	named const MIN_FAILURE_RECOVERY_REDIRECTS = 2
5	packages/runtime/src/engine/execute-event-collectors.ts	104	delta: number | undefined
5	packages/reasoning/src/kernel/loop/runner.ts	434	document on compileRunContract taskContract option
3	packages/reasoning/src/kernel/loop/turn-operations.ts	442	store on typed pass scope so guards cannot recompute
10	packages/runtime/src/engine/execute-stream.ts	246	document on bindSteeringEvents
10	packages/reasoning/src/kernel/loop/runner-terminal-verify-gate.ts	123	document on verifier context field
7	packages/reasoning/src/kernel/loop/runner-output-quality-gate.ts	168	share one commitSynthesis helper between both branches
12	packages/runtime/src/engine/execute-obs-wiring.ts	56	pin resolveVerbosity with test
10	packages/reasoning/src/kernel/loop/react-kernel.ts	221	document on KernelInput.deliveryScope
10	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	445	document on registeredApprovalTools
7	packages/runtime/src/engine/durable-resume.ts	323	share one implementation instead of mirroring
5	packages/reasoning/src/kernel/loop/exit-gate.ts	572	return a disposition with explicit ends flag
4	packages/runtime/src/engine/phases/cost-route.ts	75	validate PROVIDER_CONFIGS at load so selectCapableModel is total
12	packages/runtime/src/engine/bootstrap/skill-resolve.ts	173	test pinning equality
1	packages/reasoning/src/kernel/loop/exit-gate.ts	161	drop field and derive from proposedBy
11	packages/reasoning/src/kernel/loop/iterate-assessment-seam.ts	111	rename stillGathering
4	packages/runtime/src/engine/phases/agent-loop/setup/calibration.ts	89	type guard isModelCalibration instead of cast
unclassified	packages/reasoning/src/kernel/loop/runner.ts	509	default identity profile object instead of undefined
7	packages/runtime/src/engine/execute-run-config.ts	218	none (single resolver already shared)
3	packages/runtime/src/engine/execute-success-invariants.ts	72	single typed ctx field
4	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	335	typed plan result field
11	packages/runtime/src/engine/phases/agent-loop/setup/tool-schemas.ts	174	name consumerIntentTools
5	packages/reasoning/src/kernel/loop/runner-helpers/tier-guards.ts	90	return discriminated result nudge|force|none
10	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	315	document on runEnvironmentContext
12	packages/reasoning/src/kernel/loop/iterate-refusal-refund-seam.ts	57	test pinning empty round
5	packages/reasoning/src/kernel/loop/honest-decline-exit.ts	126	return Option or rename allUnavailable
11	packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts	108	rename metaCallsSinceLastCandidateTrace
7	packages/runtime/src/engine/phases/agent-loop/reasoning-harness-hooks.ts	168	extract shared kernelToolVisibilityParams(config) used by both sites
unclassified	packages/runtime/src/engine/phases/agent-loop/reasoning-stream-logger.ts	24	return a noop unsubscribe instead of null
unclassified	packages/runtime/src/engine/execute-run-config.ts	139	align field name with stamped key
11	packages/runtime/src/engine/phases/adaptive-model-pool.ts	32	name gate (b) in code
12	packages/runtime/src/engine/finalize/json-schema-contract.ts	40	test pinning refusal
6	packages/reasoning/src/kernel/loop/runner-helpers/grounded-terminal.ts	34	derive from a token budget constant
5	packages/runtime/src/engine/strategy-neutral-stream.ts	22	type-guard on event with disposition
11	packages/reasoning/src/kernel/loop/owed-call-retries.ts	22	rename owedCallFailedRepeatedlyWithChangedArgs
10	packages/reasoning/src/kernel/loop/wrap-up-reserve.ts	39	move loop-bound test to a leaf module to remove import inversion
11	packages/runtime/src/engine/finalize/result-verification.ts	53	rename successBeforeVerification
7	packages/runtime/src/engine/tool-disclosure.ts	124	import the kernel resolver instead of mirroring
unclassified	packages/runtime/src/engine/execute-event-collectors.ts	126	derive iteration from event ids
10	packages/reasoning/src/kernel/loop/runner-helpers/pace-terminal.ts	83	document on runTerminalSynthesis
7	packages/runtime/src/engine/phases/agent-loop/reasoning-harness-hooks.ts	377	extract shared guard used by both hooks
5	packages/runtime/src/engine/finalize/debrief-synthesis.ts	91	discriminated result
1	packages/reasoning/src/kernel/loop/turn-guard-operations.ts	801	proposeHarnessExit type/JSDoc guarantees gate accepts proposedBy:"harness"
7	packages/reasoning/src/kernel/loop/unverified-execution-claim.ts	63	claimCorrectionReason(reason) helper builds the string; format lives in one place
7	packages/reasoning/src/kernel/loop/steering-drain.ts	76	const nextIteration = state.iteration + 1 / helper iterationOfNextThink(state)
7	packages/reasoning/src/kernel/loop/unverified-execution-claim.ts	60	guardActivityKey(guard, outcome) helper shared by emitter and readers
5	packages/reasoning/src/kernel/loop/open-work.ts	123	model lastShippedTools as union {kind:"unknown"}|{kind:"shipped",names}
5	packages/runtime/src/engine/execute-event-collectors.ts	81	make decision a string-literal union
5	packages/runtime/src/engine/finalize/extract-object.ts	87	ExtractObjectOutput discriminated union by outcome
5	packages/reasoning/src/kernel/loop/runner-helpers/force-abstention.ts	19	optional field (undefined = not derivable) or discriminated union
12	packages/reasoning/src/kernel/loop/open-work.ts	137	test pinning verdict.ts counts OPEN_WORK_ADVISORY_GUARD
unclassified	packages/runtime/src/engine/finalize/debrief-synthesis.ts	118	fold debrief tokens into the returned ctx inside the finalize step so the caller cannot forget
11	packages/runtime/src/engine/finalize/result-verification.ts	57	rename allToolsUsed or split substantive/meta sets
4	packages/runtime/src/engine/finalize/act-or-answer-read.ts	13	one shared ActOrAnswerCounts type used by RunObservation and RunReport
5	packages/runtime/src/engine/bootstrap/skill-resolve.ts	129	return Option or name resolveRunSkillsIfRegistered
4	packages/reasoning/src/kernel/loop/open-work.ts	82	export a typed accessor from wire-facts.ts so a normal value import carries it
12	packages/reasoning/src/kernel/loop/runner-terminal-verify-gate.ts	226	runTerminalSynthesis owns maxTokens; test pins corrected resynthesis not truncated
4	packages/reasoning/src/kernel/loop/turn-operations.ts	274	type test that SEAM names plus GUARD names equal KernelTurnOperationName
4	packages/runtime/src/engine/start-run.ts	77	branded AbsolutePath type so the precondition is typed
unclassified	packages/reasoning/src/kernel/loop/turn-operations.ts	553	export REFUSAL_REFUND_MAX_CONSECUTIVE from proposeRefusalRefund's module and reference by name
10	packages/reasoning/src/kernel/loop/runner-helpers/grounded-terminal.ts	52	move onto ToolEvidence.substantive JSDoc; test pins 4x-failed run stays ungrounded
3	packages/reasoning/src/kernel/loop/runner-helpers/strategy-switch.ts	247	move enumeration to carryRunScopedSeeds JSDoc; test pins survival across switch
5	packages/runtime/src/engine/execute-run-config.ts	103	type reactive-intelligence options properly in runtime config
12	packages/reasoning/src/kernel/loop/runner-output-quality-gate.ts	59	test pinning harness source always synthesizes
5	packages/runtime/src/engine/execute-stream.ts	490	test pins onRunId fires before first event; document on the option
4	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	513	named EvidenceStore type documenting uncompressed semantics
7	packages/reasoning/src/kernel/loop/turn-operations.ts	100	name icsReadyToAnswer or share one field read by both consumers
unclassified	packages/runtime/src/engine/phases/agent-loop/setup/pre-loop-dispatch.ts	67	empty array instead of undefined
11	packages/runtime/src/engine/execute-obs-wiring.ts	51	rename lp to logPrefix
10	packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts	364	rationale belongs in the authorityOf table, not at each site
7	packages/runtime/src/engine/finalize/derive-outcome.ts	86	function suppresses receipt itself so callers stop mirroring
unclassified	packages/runtime/src/engine/phases/agent-loop/reasoning-harness-hooks.ts	1	error-site strings via one constant
10	packages/reasoning/src/kernel/loop/terminal-pipeline.ts	185	step doc in loop-stop.ts; drop at site
10	packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts	311	rationale belongs in the authorityOf table
7	packages/runtime/src/engine/phases/agent-loop/reasoning-post-think.ts	222	helper runIterationCount(ctx)
10	packages/runtime/src/engine/execute-stream.ts	252	JSDoc on StreamScope in stream-scope.ts
0	packages/reasoning/src/kernel/loop/strategy-exit-gate.ts	49	import from exit-gate.js at call sites and drop the re-export
unclassified	packages/reasoning/src/kernel/loop/terminal-pipeline.ts	130	single ordered array of [name, impl] pairs
unclassified	packages/runtime/src/engine/execute-telemetry-notice.ts	1	inject notices manager via a layer (no module global)
8	packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts	142	return updated counters in the result type and drop 'mutated'
2	packages/runtime/src/engine/finalize/run-finalize.ts	43	Pick<ExecutionResult,...>
4	packages/runtime/src/engine/run-resume.ts	36	branded SerializedKernelState type
5	packages/reasoning/src/kernel/loop/iterate-control-plane-seams.ts	65	discriminated union result instead of null
3	packages/reasoning/src/kernel/loop/plan-budget.ts	54	one planBudget object set atomically
7	packages/runtime/src/engine/execute-stream.ts	636	rename helper closeSteeringAndReport
7	packages/reasoning/src/kernel/loop/turn-guard-operations.ts	645	named helper resetOracleNudges
4	packages/runtime/src/engine/util.ts	160	narrow return type to Exclude<TaskComplexity,"expert">
7	packages/reasoning/src/kernel/loop/turn-guard-operations.ts	578	named oracle escalation helper
4	packages/reasoning/src/kernel/loop/terminal-pipeline.ts	182	step type that returns void (observe step)
4	packages/reasoning/src/kernel/loop/iterate-refusal-refund-seam.ts	49	typed intervention kind field instead of whatChanged text
4	packages/runtime/src/engine/exportable-steps.ts	26	type ExportableStep.metadata.contentParts
0	packages/reasoning/src/kernel/loop/turn-operations.ts	339	delete the unused recall capture or wire it into the prompt
5	packages/runtime/src/engine/loop-stop-resume.ts	115	return a typed LoopStopTap object
unclassified	packages/reasoning/src/kernel/loop/unverified-execution-claim.ts	87	export the prefix constant from claimed-actions.ts, used by both
12	packages/runtime/src/engine/execute-run-exit.ts	41	table-driven test pinning the mapping
11	packages/reasoning/src/kernel/loop/runner-helpers/deliverable-decision.ts	243	rename field reconciledStatus
10	packages/runtime/src/engine/finalize/telemetry-emit.ts	191	readActOrAnswerCounts JSDoc
11	packages/reasoning/src/kernel/loop/exit-gate.ts	396	named constant/test pinning handoff never success
5	packages/runtime/src/engine/finalize/debrief-synthesis.ts	338	type check via DebriefPayload outcome union
6	packages/reasoning/src/kernel/loop/plan-budget.ts	71	rename PLAN_BUDGET_MAX_MULTIPLE
10	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	291	slot docs
11	packages/runtime/src/engine/execute-run-config.ts	141	name workspaceContextEnabled
unclassified	packages/runtime/src/engine/finalize/debrief-synthesis.ts	103	compute as named predicate
unclassified	packages/runtime/src/engine/execute-run-config.ts	134	derive both from one object
unclassified	packages/runtime/src/engine/execute-stream.ts	63	inline at the use site
5	packages/runtime/src/engine/finalize/result-verification.ts	165	union type
11	packages/reasoning/src/kernel/loop/turn-operations.ts	281	rename UNANCHORED_TURN_OPERATIONS
unclassified	packages/reasoning/src/kernel/loop/iterate-input-order-seam.ts	30	explicit switch check named in code
7	packages/runtime/src/engine/finalize/local-learning.ts	28	import the shared type
11	packages/runtime/src/engine/phases/agent-loop/setup/pre-loop-dispatch.ts	61	rename ctxAfterPhases
10	packages/reasoning/src/kernel/loop/runner-helpers/pace-terminal.ts	120	doc on pace.burnRatio
6	packages/reasoning/src/kernel/loop/strict-call-budget.ts	36	rename worstCaseInputPerMillion
unclassified	packages/runtime/src/engine/phases/agent-loop/think-context.ts	26	normalize selectedModel to one form
10	packages/runtime/src/engine/execute-stream.ts	162	JSDoc on ActiveRuns
5	packages/runtime/src/engine/loop-stop-resume.ts	82	return Option
12	packages/reasoning/src/kernel/loop/terminal-pipeline.ts	197	test pins
unclassified	packages/reasoning/src/kernel/loop/runner-helpers/grounding-block.ts	93	outcome kind 'defer'
5	packages/runtime/src/engine/execute-run-exit.ts	90	type guard or common Error-based union
5	packages/runtime/src/engine/finalize/result-verification.ts	167	discriminated union by verdict
12	packages/reasoning/src/kernel/loop/runner-helpers/flail-signature.ts	70	test pinning both patterns
7	packages/runtime/src/engine/finalize/run-finalize.ts	217	helper delegationLinkOf(task)
2	packages/runtime/src/engine/util.ts	372	derive normalized type via Pick of TaskResult.metadata so fields cannot be dropped
10	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	285	slot docs
1	packages/reasoning/src/kernel/loop/runner-helpers/deliverable.ts	244	route terminate() paths through the writer
11	packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts	130	rename missingRequiredTools
2	packages/runtime/src/engine/finalize/failure-cause.ts	21	derive with Pick
4	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	269	typed tryPromise helper
12	packages/runtime/src/engine/execute-stream.ts	333	test pinning ToolCallStarted/Completed reach the stream
unclassified	packages/reasoning/src/kernel/loop/runner-helpers/deliverable.ts	118	constructor returned by getDeliverableObservationContent
11	packages/reasoning/src/kernel/loop/iterate-guard-seams.ts	23	rename saveBestObservationsNearContextPressure
12	packages/reasoning/src/kernel/loop/runner-forced-abstention-inputs.ts	1	ratchet lint enforcing call sites
10	packages/reasoning/src/kernel/loop/terminal-pipeline.ts	132	step doc in killswitch-stop.ts
11	packages/runtime/src/engine/execute-stream.ts	75	rename closeAndTakeUnconsumedSteering
unclassified	packages/runtime/src/engine/bootstrap/skill-activatable.ts	28	type
12	packages/reasoning/src/kernel/loop/runner-helpers/force-abstention.ts	1	import-boundary lint/test enforcing purity
unclassified	packages/reasoning/src/kernel/loop/turn-operations.ts	80	factory creating fresh locals per pass
unclassified	packages/runtime/src/engine/execute-success-invariants.ts	42	explicit opt-out flag
10	packages/reasoning/src/kernel/loop/iterate-assessment-seam.ts	372	rationale belongs in the authorityOf table
5	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	348	type relevantTools as optional classifier result so hasClassification is explicit
11	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	297	rename strongTierModelId
4	packages/runtime/src/engine/durable-resume.ts	39	branded SerializedKernelState
12	packages/reasoning/src/kernel/loop/runner.ts	803	lint ratchet: no post-loop logic in runner.ts
12	packages/reasoning/src/kernel/loop/runner.ts	760	ratchet lint enforcing call site
8	packages/reasoning/src/kernel/loop/runner-helpers/loop-resolution.ts	77	return updated counters
unclassified	packages/runtime/src/engine/finalize/debrief-synthesis.ts	101	compute as named predicate
2	packages/runtime/src/engine/util.ts	370	derive via Pick
11	packages/reasoning/src/kernel/loop/runner-helpers/tool-health.ts	83	rename streakStartIndex
4	packages/runtime/src/engine/durable-resume.ts	138	branded SerializedKernelState
4	packages/reasoning/src/kernel/loop/iterate-bookkeeping-refund-seam.ts	70	typed ledger kind instead of text prefix
9	packages/runtime/src/engine/finalize/telemetry-emit.ts	301	emitErrorSwallowed instead of empty catch
5	packages/runtime/src/engine/steerable-runs.ts	18	SteeringReceipt union JSDoc
5	packages/reasoning/src/kernel/loop/budget-pre-call.ts	29	Option
4	packages/runtime/src/engine/execute-obs-wiring.ts	80	type ObsLike.verbosity() as ExecutionVerbosity and drop cast
2	packages/reasoning/src/kernel/loop/exit-gate.ts	159	Omit<GuardFiredEvent,"outcome">
3	packages/runtime/src/engine/durable-resume.ts	302	pass a RunOwner object
7	packages/runtime/src/engine/phases/agent-loop/reasoning-harness-hooks.ts	253	helper continuationOr(prev, cont)
10	packages/reasoning/src/kernel/loop/terminate.ts	39	Make TerminateReason the self-documenting enum (JSDoc per member) so the common-values list is not duplicated
5	packages/reasoning/src/kernel/loop/exit-gate.ts	556	Put JSDoc on the DeclineCheck/ExitGateRecord field or make it a discriminated record variant
9	packages/runtime/src/engine/finalize/telemetry-emit.ts	304	Route through emitErrorSwallowed like the sibling catches instead of an empty catch
4	packages/runtime/src/engine/human-gate.ts	127	Test pins ordering; or return a sorted/typed queue
10	packages/runtime/src/engine/phases/cost-route.ts	78	Move into selectCapableModel JSDoc and pin with a test that tierModels overrides are still window-gated
11	packages/reasoning/src/kernel/loop/runner-helpers/recovery-steering.ts	265	Rename to lastExecutedErrorByTool
4	packages/runtime/src/engine/phases/agent-loop/think-context.ts	1	Type memoryContext/selectedModel in the ExecutionContext schema to remove the widening
8	packages/reasoning/src/kernel/loop/runner.ts	501	Keep scratchpad a single source of truth (derive from state each use) or hold it immutable in state
5	packages/runtime/src/engine/phases/agent-loop/cache-check.ts	38	Return a discriminated union {hit: ctx with response} | {miss}
4	packages/runtime/src/engine/phases/cost-track.ts	1	Type ctx.metadata.cacheHit on ExecutionContext so the coupling is compile-checked
5	packages/runtime/src/engine/run-interrupt.ts	128	Move to failureOf JSDoc / discriminate with a typed reason union and test
7	packages/runtime/src/engine/phases/agent-loop/reasoning-post-think.ts	76	Extract a single logEpisode helper called from the finalize seam for both paths
4	packages/runtime/src/engine/bootstrap/skill-activatable.ts	18	Type ctx.metadata values as JSON-serializable so a Map is a compile error
11	packages/runtime/src/engine/answer-release-gate.ts	37	Rename makeHeldFinalAnswerBus; pin with the existing seam test
11	packages/reasoning/src/kernel/loop/output-assembly.ts	5	Name the tag constant FRAMEWORK_INSTRUMENTATION_KEY and document it on the step metadata type
12	packages/reasoning/src/kernel/loop/turn-operations.ts	645	Have forkIterLearnWrite own the cursor rule and return cursors unchanged when no layer; pin with a test
5	packages/reasoning/src/kernel/loop/runner-helpers/loop-resolution.ts	88	Return a discriminated {kind:'exit'}|{kind:'continue'} result
9	packages/runtime/src/engine/execute-completion-obs.ts	115	Use emitErrorSwallowed in the catch
7	packages/reasoning/src/kernel/loop/finalize.ts	47	Extract named predicates isFormatWrong / isIncomplete so the conditions read as code
10	packages/runtime/src/engine/execute-stream.ts	513	Document/pin in RunStore.prune JSDoc and a test that resumable runs survive
12	packages/reasoning/src/kernel/loop/output-synthesis.ts	1	Test that every terminate reason calls finalizeOutput
12	packages/reasoning/src/kernel/loop/exit-gate.ts	368	Pin with a test that unfinishedEvidence is recomputed from steps
unclassified	packages/runtime/src/engine/bootstrap/skill-postprocess.ts	1	Split into named functions per step so the list is the code
8	packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts	140	Return updated counters in StallStepResult and keep args immutable
4	packages/runtime/src/engine/loop-stop-resume.ts	154	Rename continuedFromRunId and type it as RunId
4	packages/runtime/src/engine/phases/agent-loop/setup/pre-loop-dispatch.ts	71	Use readonly string[] defaulting to [] and rename advisoryTools
unclassified	packages/reasoning/src/kernel/loop/runner.ts	331	Seed nominatedTools in the initial state construction so order does not matter
11	packages/runtime/src/engine/execute-stream.ts	81	Rename TOOL_RESULT_STREAM_MAX_CHARS
11	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	504	Name the key SWITCHED_TO_LATEST_PASS and pin with a test
4	packages/reasoning/src/kernel/loop/turn-operations.ts	96	Type as readonly ToolName[] and rename guardRefusedCallsThisStep
5	packages/runtime/src/engine/bootstrap/skill-resolve.ts	51	Make catalogXml string|undefined or render the XML where used
7	packages/runtime/src/engine/phases/agent-loop/reasoning-harness-hooks.ts	268	Extract named predicate madeNoProgress(pass)
unclassified	packages/runtime/src/engine/phases/agent-loop/setup/tools-registry.ts	63	Make checkAllowedToolsMismatch ignore FRAMEWORK_TOOL_NAMES itself
7	packages/runtime/src/engine/run-resume.ts	28	Share one mintRunSuffix helper with fork ids
unclassified	packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts	60	Split into plainNudge/escalatedNudge named functions
7	packages/reasoning/src/kernel/loop/contract-outstanding.ts	85	Extract unverifiedClaimItems(...) named helper
unclassified	packages/reasoning/src/kernel/loop/turn-operations.ts	86	Compute and carry passAdvancedIteration boolean
12	packages/runtime/src/engine/answer-release-gate.ts	65	Pin with a test over blocked and failed runs
3	packages/reasoning/src/kernel/loop/plan-budget.ts	56	Group planBudget* fields into one optional planBudget object
3	packages/reasoning/src/kernel/loop/plan-budget.ts	81	Validate in planBudget() and pin with a property test
10	packages/reasoning/src/kernel/loop/runner.ts	459	Document on emitContractCompiled signature
3	packages/runtime/src/engine/execute-stream.ts	166	Nest identity under durable-run options
11	packages/reasoning/src/kernel/loop/runner-helpers/horizon-profile.ts	61	Rename HORIZON_VETO_WINDOW_ENTRIES
5	packages/runtime/src/engine/steering-events.ts	15	Fold into bindSteeringEvents with optional stream parameter
11	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	161	Name the producer in appendExperienceTips JSDoc
11	packages/reasoning/src/kernel/loop/runner-helpers/strategy-switch.ts	265	Name field carriedProtocolStrikes; pin with a strategy-switch test
10	packages/reasoning/src/kernel/loop/iterate-assessment-seam.ts	1	Move the script anchor note next to the inline block in iterate-pass.ts
6	packages/reasoning/src/kernel/loop/strict-call-budget.ts	34	Rename inputUsdPerMillion/outputUsdPerMillion
0	packages/reasoning/src/kernel/loop/open-work.ts	234	File an issue / ADR or stamp a turn marker on state; then delete
1	packages/reasoning/src/kernel/loop/runner-post-loop-deliverable.ts	230	Make extraMeta absence the default of commitDeliverable and pin with a test
11	packages/reasoning/src/kernel/loop/wrap-up-reserve.ts	33	Rename record to gateRecord
7	packages/reasoning/src/kernel/loop/turn-guard-operations.ts	208	Have the steer emission helper open the signal itself
4	packages/reasoning/src/kernel/loop/runner-terminal-verify-gate.ts	406	Encode severity->action as a typed table with a test
11	packages/reasoning/src/kernel/loop/terminal-pipeline.ts	98	Rename finalPassInput
12	packages/runtime/src/engine/execute-calibration-record.ts	1	Pin with a test that no consumer reads it; keep in run-started.config only
unclassified	packages/runtime/src/engine/phases/agent-loop/think-context.ts	49	Add model?: string to LLMResponse in llm-provider
11	packages/reasoning/src/kernel/loop/finalize.ts	130	Rename forceSynthesis
unclassified	packages/runtime/src/engine/execute-calibration-record.ts	13	Add an explicit 'absent' member or normalise input before recording
10	packages/reasoning/src/kernel/loop/runner-helpers/tier-guards.ts	50	Document the 3-step grace on LOW_DELTA_MIN_ITERATION and drop it here
5	packages/reasoning/src/kernel/loop/unverified-execution-claim.ts	68	Return a typed result carrying guard-off state
8	packages/reasoning/src/kernel/loop/runner-helpers/loop-resolution.ts	79	Return updated counters in the result and keep args immutable
5	packages/reasoning/src/kernel/loop/iterate-assessment-seam.ts	191	Return a discriminated result from the discriminator
11	packages/reasoning/src/kernel/loop/turn-operations.ts	504	Name the param untriedRouteCandidates
8	packages/runtime/src/engine/execute-success-invariants.ts	1	Return the markers instead of mutating ctx.metadata
12	packages/runtime/src/engine/finalize/derive-outcome.ts	182	Golden-receipt test pinning no effects key on ordinary runs
5	packages/runtime/src/engine/execute-stream.ts	462	Extract installDurableCheckpointing(...) returning Option so the gate is inside the helper
12	packages/reasoning/src/kernel/loop/runner-helpers/grounding-block.ts	117	Pin with test that exhausted retries yield kind 'degrade'
unclassified	packages/runtime/src/engine/finalize/extract-object.ts	33	Make required in both success and failure variants
12	packages/runtime/src/engine/stream-abort-terminal.ts	30	Test calling release twice
4	packages/reasoning/src/kernel/loop/phase-hooks.ts	11	Narrow PhaseHookFn result type to exclude skip until defined, or file an issue
0	packages/runtime/src/engine/phases/complete.ts	1	Remove stale line 10 reference
12	packages/runtime/src/engine/finalize/status-authority.ts	102	Test pins the three shapes
11	packages/reasoning/src/kernel/loop/open-work.ts	206	Rename owedToolsByItem
1	packages/reasoning/src/kernel/loop/iterate-control-plane-seams.ts	277	Gate the post-loop block on the exit-gate record and pin with a test
4	packages/runtime/src/engine/runtime-context.ts	142	Brand as EpochMs
unclassified	packages/runtime/src/engine/provider-key-preflight.ts	22	Derive from provider capability metadata (requiresApiKey) in llm-provider
10	packages/reasoning/src/kernel/loop/turn-operations.ts	564	Move into proposeBookkeepingRefund JSDoc
unclassified	packages/reasoning/src/kernel/loop/exit-gate.ts	460	Derive inside the decision from history instead of a flag
4	packages/runtime/src/engine/finalize/telemetry-emit.ts	63	Import the shared entropy log entry type instead of redeclaring
5	packages/reasoning/src/kernel/loop/runner-helpers/deliverable.ts	79	Use 'grounded' | 'ungrounded' | 'not-evaluated'
10	packages/reasoning/src/kernel/loop/react-kernel.ts	186	Pass explicitly or document on buildRunEnvelope
1	packages/reasoning/src/kernel/loop/runner-output-quality-gate.ts	127	Route through commitDeliverable so the single writer applies
0	packages/reasoning/src/kernel/loop/runner.ts	96	Point importers at runner-helpers/deliverable.js and delete the re-export
2	packages/runtime/src/engine/execute-result-assembly.ts	231	Type the metadata projection so untyped top-level keys fail compilation
12	packages/runtime/src/engine/finalize/status-authority.ts	27	Pin order with a test
4	packages/runtime/src/engine/finalize/failure-cause.ts	29	Type markers as Partial<Record<MarkerKey, boolean>> exported from status-authority
12	packages/reasoning/src/kernel/loop/exit-gate-answer.ts	7	Enforce purity via an import-boundary check
4	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	489	Have adaptive return the sub-strategy in a typed resolvedStrategy field
4	packages/runtime/src/engine/runtime-context.ts	101	Type as Map<TaskId, ExecutionContext>
10	packages/reasoning/src/kernel/loop/runner-helpers/loop-resolution.ts	289	Document on lastDeliverableText/hasUnresolvedThoughts
12	packages/reasoning/src/kernel/loop/terminal-pipeline.ts	77	Pin with a terminal-pipeline test
5	packages/runtime/src/engine/run-kernel-turns.ts	50	Type intervention metadata as a union
12	packages/runtime/src/engine/execute-completion-obs.ts	26	Pin with a table test
12	packages/runtime/src/engine/bootstrap/skill-resolve.ts	36	Pin with a test that bodies never appear
unclassified	packages/runtime/src/engine/finalize/debrief-synthesis.ts	129	Emit FinalAnswerProduced from its own step
10	packages/reasoning/src/kernel/loop/turn-guard-operations.ts	468	Move into the authorityOf table
5	packages/runtime/src/engine/execute-stream.ts	72	Use the AgentEvent union
unclassified	packages/runtime/src/engine/phases/agent-loop/reasoning-think.ts	420	Default in config schema
12	packages/runtime/src/engine/llm-in-flight.ts	27	Clamp and test
7	packages/reasoning/src/kernel/loop/output-synthesis.ts	284	Import the prefix constants from tool-execution.ts and build the regex from them
5	packages/reasoning/src/kernel/loop/unverified-execution-claim.ts	126	Encode as a discriminated union with member JSDoc
12	packages/reasoning/src/kernel/loop/plan-budget.ts	236	Return undefined and pin
7	packages/runtime/src/engine/phases/agent-loop/reasoning-harness-hooks.ts	273	Extract runReflectVerification named step
12	packages/runtime/src/engine/phases/agent-loop/reasoning-harness-hooks.ts	339	Test pinning REVISE triggers one re-run
unclassified	packages/reasoning/src/kernel/loop/contract-outstanding.ts	48	Have describeUnmet return items
12	packages/reasoning/src/kernel/loop/runner.ts	726	Test pinning exactly-once ordered ledger taps
10	packages/reasoning/src/kernel/loop/unverified-execution-claim.ts	138	JSDoc on the args fields
5	packages/reasoning/src/kernel/loop/strict-call-budget.ts	52	Use a discriminated {priced:false}
12	packages/runtime/src/engine/execute-run-exit.ts	29	Pin with test
5	packages/runtime/src/engine/finalize/json-schema-contract.ts	100	Return {supported:true}|{problems}
1	packages/reasoning/src/kernel/loop/runner-helpers/stall-deliverable.ts	414	Define 'soft' once on ExitProposal kind JSDoc
11	packages/runtime/src/engine/execute-calibration-record.ts	37	Use undefined or 'defaults'
12	packages/reasoning/src/kernel/loop/loop-stop.ts	175	Test pins
10	packages/reasoning/src/kernel/loop/contract-outstanding.ts	81	Move to unlandedActions JSDoc
unclassified	packages/reasoning/src/kernel/loop/exit-gate.ts	424	Add a 'strategy' proposer member and make required
12	packages/reasoning/src/kernel/loop/wrap-up-reserve.ts	27	Test asserts distinct guard names
unclassified	packages/runtime/src/engine/tool-disclosure.ts	43	Derive from VALUES minus deprecated list
11	packages/reasoning/src/kernel/loop/exit-gate.ts	359	Rename EVIDENCE_CHARS_PER_OBSERVATION
11	packages/runtime/src/engine/run-kernel-turns.ts	30	Rename passRanKernelStrategy
11	packages/reasoning/src/kernel/loop/honest-decline-exit.ts	147	Rename everyFailureIsPermanent
11	packages/runtime/src/engine/phases/agent-loop/reasoning-harness-hooks.ts	65	Rename CONTINUATION_ANSWER_MAX_CHARS
4	packages/runtime/src/engine/human-gate.ts	129	Return a named Unsubscribe type or Scope
11	packages/runtime/src/engine/execute-run-config.ts	214	Rename unknownGuardIds
11	packages/runtime/src/engine/phases/agent-loop/setup/tool-schemas.ts	311	Name MIN_FILTERED_TOOLS = 2
10	packages/reasoning/src/kernel/loop/iterate-guard-seams.ts	34	Document 5% rule on shouldAutoCheckpoint
5	packages/runtime/src/engine/human-gate.ts	99	Use a discriminated reason union
7	packages/runtime/src/engine/durable-resume.ts	350	Share one generic persistPause
unclassified	packages/runtime/src/engine/finalize/result-verification.ts	135	Introduce SEVERITY_RANK const
4	packages/runtime/src/engine/human-gate.ts	59	Type as 'form'|'choice'|'confirmation'
```
