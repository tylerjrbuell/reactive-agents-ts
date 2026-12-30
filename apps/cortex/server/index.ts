import { Elysia } from "elysia";
import { Effect } from "effect";
import { createCortexRuntime } from "./runtime.js";
import { savedRunDefaults } from "./services/run-defaults.js";
import { runsRouter } from "./api/runs.js";
import { runFailuresRouter } from "./api/run-failures.js";
import { runDelegationsRouter } from "./api/run-delegations-routes.js";
import type { RunId } from "./types.js";
import { makeRunCauseReader } from "./services/run-cause.js";
import { makeMcpServerTester } from "./services/mcp-server-test.js";
import { defaultMcpProbeDeps } from "./services/mcp-probe.js";
import { CortexRunnerService } from "./services/runner-service.js";
import { CortexStoreService } from "./services/store-service.js";
import { applyRunChanges, launchOf } from "./services/run-lineage.js";
import { WEB_SEARCH_KEY_IDS } from "./services/web-search-keys.js";
import { makeRunFactsReader } from "./services/run-facts-reader.js";
import { traceDirs } from "./services/run-trace-file.js";
import { agentConfigSourceRouter } from "./api/agent-config-source.js";
import { messagesRouter } from "./api/messages.js";
import { agentsRouter } from "./api/agents.js";
import { toolsRouter } from "./api/tools.js";
import { mcpServersRouter } from "./api/mcp-servers.js";
import { mcpOAuthRouter } from "./api/mcp-oauth.js";
import { connectorsRouter } from "./api/connectors.js";
import { skillsRouter } from "./api/skills.js";
import { modelsRouter } from "./api/models.js";
import { modelThroughputRouter } from "./api/model-throughput.js";
import { modelInsightsRouter } from "./api/model-insights.js";
import { costsRouter } from "./api/costs.js";
import { budgetsRouter } from "./api/budgets.js";
import { preferencesRouter } from "./api/preferences.js";
import { useBudgetDatabase } from "./services/budget-gate.js";
import { crashedRunsRouter } from "./api/crashed-runs.js";
import { chatRouter } from "./api/chat.js";
import { chatModeRoute } from "./api/chat-mode-route.js";
import { chatConfigReplaceRoute } from "./api/chat-config-replace-route.js";
import { chatResumeRoute, loopStoppedRunsRouter } from "./api/loop-stop-routes.js";
import { chatSteerRoute } from "./api/chat-steer-route.js";
import { chatApprovalStartRoute } from "./api/chat-approval-start-route.js";
import { chatPlanRoute } from "./api/chat-plan-route.js";
import { ChatBtwService } from "./services/chat-btw.js";
import { memoryRouter } from "./api/memory.js";
import { MemoryInspector } from "./services/memory-inspector.js";
import { agentSkillsRouter } from "./api/agent-skills.js";
import { AgentSkillsService, defaultRefineAgent } from "./services/agent-skills.js";
import { recordSkillControlEvents } from "./db/skill-lifecycle-queries.js";
import { promptRouter } from "./api/prompts.js";
import { toolsetRouter } from "./api/toolsets.js";
import { useToolsetDatabase } from "./services/custom-toolsets.js";
import { templateResolveRouter } from "./api/template-resolve.js";
import { variablesRouter } from "./api/variables.js";
import { useVariableDatabase } from "./services/global-variables.js";
import { healthRouter } from "./api/health.js";
import { providerKeysRouter } from "./api/provider-keys.js";
import { judgmentRouter } from "./api/judgment.js";
import { ollamaSettingsRouter } from "./api/ollama-settings.js";
import { voiceRouter } from "./api/voice.js";
import { VoiceSettingsStore } from "./services/voice/voice-settings.js";
import { createSpeechSupervisor, execDockerRunner } from "./services/voice/speech-supervisor.js";
import { installOllamaEndpointStore, OllamaEndpointStore } from "./services/ollama-cloud.js";
import { installProviderKeyStore, ProviderKeyStore } from "./services/provider-key-store.js";
import { isolateRunLedger, prepareCortexStorage } from "./services/cortex-data-dir.js";
// Data-dir resolution and the legacy `./.cortex` copy, for hosts such as `rax cortex`.
export {
  CORTEX_DATA_DIR_ENV,
  CORTEX_MIGRATE_ENV,
  defaultCortexDataDir,
  migrateCortexDataDir,
  resolveCortexDataDir,
} from "./services/cortex-data-dir.js";
export type { CortexDataDirPlacement, CortexDataDirSource, CortexDataMigration } from "./services/cortex-data-dir.js";
import { gatewayRouter } from "./api/gateway.js";
import { channelHubRouter } from "./api/channel-hub.js";
import { webhookChannelRouter } from "./api/webhook-channel.js";
import { ChannelCredentials } from "./services/channel-credentials.js";
import { dirname, join, resolve as resolvePath, sep } from "node:path";
import { capabilitiesRouter } from "./api/capabilities.js";
import { workspaceRouter } from "./api/workspace.js";
import { evalsRouter } from "./api/evals.js";
import { botInboxRouter } from "./api/bot-inbox.js";
import { autonomicsRouter } from "./api/autonomics.js";
import { CortexIngestService } from "./services/ingest-service.js";
import { syncHomeChatPatchToBot } from "./services/bot-home-chat-sync.js";
import { listBotWorkers, updateBotWorkerRuntimeState } from "./services/bot-workers.js";
import { triggersRouter } from "./api/triggers.js";
import { reflexesRouter } from "./api/reflexes.js";
import { persistReflexInboxDelivery } from "./services/reflex-delivery.js";
import { makeGatewayRunDeliverySink } from "./services/autonomous-run-delivery.js";
import { ReflexRuntimeSupervisor } from "./services/reflex-supervisor.js";
import { mintStimulusId } from "./services/stimulus/types.js";
import type { TriggerRecord } from "./services/triggers-eval.js";
import { processesRouter } from "./api/processes.js";
import { externalMcpRouter } from "./api/external-mcp.js";
import { opsRouter } from "./api/ops.js";
import { trustRouter } from "./api/trust.js";
import { useTrustGrantDatabase } from "./services/sqlite-trust-grant-store.js";
import { createBridgeOfferBroadcaster, createCortexOpOfferStore } from "./ops/offer-store.js";
import type { ExternalMcpDeps } from "./services/external-mcp-server.js";
import { createRunTokenService, ensureUserTokenFile, type RunTokenService } from "./services/run-tokens.js";
import { strategyConflictRouter } from "./api/strategy-conflict.js";
import { EvalRunService } from "./services/eval-runner.js";
import { getCase } from "./db/eval-queries.js";
import { ChatSessionBusyError, ChatSessionService } from "./services/chat-session-service.js";
import { backfillOneLog } from "./db/one-log-backfill.js";
import { sweepStaleSessionScratchDirs } from "./services/session-scratch-dir.js";
import { ChatScheduleService } from "./services/chat-schedule-service.js";
import { ChatGoalService } from "./services/chat-goal-service.js";
import { DetachedTurns } from "./services/chat-detached-turn.js";
import {
  createBridgeWorkerStreamBroadcaster,
  installBotWorkerDetachedTurns,
  installBotWorkerStreamBroadcaster,
} from "./services/bot-worker-live-stream.js";
import {
  installBotWorkerWakeupService,
  makeBotWorkerWakeupService,
} from "./services/bot-worker-wakeup.js";
import { installBotWorkerTurnRunner } from "./services/bot-worker-message-turn.js";
import { deliverPlainAnswerAsPeerReply, installPeerTurnRunner } from "./services/peer-message-wakeup.js";
import { makeDetachedRunner } from "./services/chat-detached-run.js";
import { ChatProposalService } from "./services/chat-proposal-service.js";
import { createProposalHost } from "./services/proposal-host.js";
import { handleIngestMessage, INGEST_MAX_BYTES } from "./ws/ingest.js";
import {
  handleLiveOpen,
  handleLiveClose,
  replayRunEvents,
  type LiveWsData,
} from "./ws/live.js";
import type { ElysiaWS } from "elysia/ws";
import { CortexEventBridge } from "./services/event-bridge.js";
import {
  createBridgeResourceEmitter,
  emitResourceChanged,
  installResourceEventEmitter,
} from "./services/resource-events.js";
import type { CortexConfig, CortexMcpConfig } from "./types.js";
import { defaultCortexConfig } from "./types.js";
import { cortexBanner, cortexLog } from "./cortex-log.js";
import { applyCortexProcessDefaults, cortexEnv, parseCortexMcpScopes, writableProcessEnv } from "./env-config.js";
import { CortexStartRefusedError } from "./errors.js";
import { closeOrphanedChatRuns, getGatewayAgent, runStartedByCortex } from "./db/queries.js";
import { closePhantomChatRun } from "./db/held-run-close.js";
import { listMcpServers } from "./db/mcp-queries.js";
import { isLoopbackHost, resolveCortexHostname } from "./listen-host.js";
import { bindRefusal, guardConfigFromEnv, guardRequest, type RequestGuardConfig } from "./request-guard.js";

/**
 * Largest request body the server reads (Bun's default is 128 MB). The biggest legitimate body
 * is a voice recording (`MAX_AUDIO_BYTES`, 25 MB); this leaves room for its framing.
 */
const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;

/** Base URL for startup log and “open browser” (aligns with CORTEX_URL when set). */
function cortexListenDisplayUrl(port: number): string {
  const raw = cortexEnv().url;
  if (raw) {
    try {
      const u = new URL(raw);
      return `${u.protocol}//${u.host}`;
    } catch {
      /* ignore invalid CORTEX_URL */
    }
  }
  return `http://127.0.0.1:${port}`;
}

/**
 * Start the Cortex API + WebSocket server (and the built UI when present).
 * Binds `127.0.0.1` unless `config.hostname` or `CORTEX_HOST` says otherwise.
 */
export async function startCortexServer(
  config: Partial<CortexConfig> = {},
): Promise<StartedCortexServer> {
  // Merge with defaults so callers can pass partial config (e.g. just { port }).
  // Auto-resolve UI assets path when not provided, so npm consumers get the bundled UI
  // without configuration. From dist/index.js → `../ui/build`. From source server/index.ts →
  // `../ui/build`. Both layouts go up one level to reach the package root.

  // Off loopback the API needs an access token; refuse to start before anything is opened or bound.
  applyCortexProcessDefaults();
  const env = cortexEnv();
  const token = (config.token ?? env.token)?.trim() || undefined;
  const refusal = bindRefusal(resolveCortexHostname(config.hostname, env.raw), token);
  if (refusal !== undefined) throw new CortexStartRefusedError({ message: refusal });

  // Data and keys are per user (services/cortex-data-dir.ts): an explicit dbPath/dataDir, else
  // REACTIVE_AGENTS_CORTEX_DIR, else a legacy ./.cortex (used, with a notice), else
  // ~/.reactive-agents/cortex. A legacy key pair is copied once into the per-user key store.
  const storage = prepareCortexStorage({
    ...(config.dbPath !== undefined ? { dbPath: config.dbPath } : {}),
    ...(config.dataDir !== undefined ? { dataDir: config.dataDir } : {}),
    ...(config.keysDir !== undefined ? { keysDir: config.keysDir } : {}),
    ...(config.migrateLegacyData !== undefined ? { migrateLegacyData: config.migrateLegacyData } : {}),
    env: env.raw,
  });
  for (const notice of storage.notices) cortexLog(notice.level, "storage", notice.message);
  // An isolated desk keeps its run ledger in its own data dir (env.raw is process.env, so the
  // ledger readers below and the framework's run-store writer both see the new base).
  const isolatedRunsBase = isolateRunLedger(storage.placement, writableProcessEnv());
  if (isolatedRunsBase !== undefined) cortexLog("info", "storage", `run ledger: ${isolatedRunsBase}`);
  cortexLog("info", "storage", `data: ${storage.placement.dir} · provider keys: ${storage.keysDir}`);

  const resolvedConfig: CortexConfig = {
    ...defaultCortexConfig,
    ...config,
    dbPath: storage.placement.dbPath,
    staticAssetsPath:
      config.staticAssetsPath ??
      defaultCortexConfig.staticAssetsPath ??
      new URL("../ui/build", import.meta.url).pathname,
  };

  const runtime = createCortexRuntime(resolvedConfig);
  // Custom toolsets expand at the build boundary (services/custom-toolsets.ts).
  useToolsetDatabase(runtime.rawDb);
  // Global variables resolve at every launch boundary (services/global-variables.ts).
  useVariableDatabase(runtime.rawDb);
  // Spend budgets: the start check and the per-run cap read them (services/budget-gate.ts).
  useBudgetDatabase(runtime.rawDb);
  // Scoped TrustGrants: shared SQLite store injected into every built agent (services/sqlite-trust-grant-store.ts).
  useTrustGrantDatabase(runtime.rawDb);

  // Provider keys saved in Settings live in the per-user key store shared with `rax`
  // (services/provider-key-store.ts); every build path reads them through `providerKeyForAgent`.
  const providerKeys = new ProviderKeyStore({ dir: storage.keysDir });
  installProviderKeyStore(providerKeys);
  // The Ollama endpoint saved in Settings (Ollama Cloud preset) applies to every agent build
  // and probe in this process (services/ollama-cloud.ts).
  const ollamaEndpoint = new OllamaEndpointStore(dirname(resolvedConfig.dbPath));
  installOllamaEndpointStore(ollamaEndpoint);

  const bridgeSvc = await Effect.runPromise(
    CortexEventBridge.pipe(Effect.provide(runtime.bridgeLayer)),
  );
  installResourceEventEmitter(createBridgeResourceEmitter(bridgeSvc));

  // The channel hub hosts every messaging channel (`CORTEX_CHANNEL_HUB=off` hands them back to the
  // per-agent host). `start()` imports per-agent config synchronously, so it must run before `hydrate`:
  // from then on the legacy host skips the channels the hub owns (one poller per bot token).
  if (runtime.hub.isEnabled) {
    runtime.gateway.attachChannelHub(runtime.hub);
    void runtime.hub.start();
  }

  // Hydrate gateway agents — starts persistent processes for all active agents
  void runtime.gateway.hydrate();

  // Hydrate gateway agents — starts persistent processes for all active agents
  void runtime.gateway.hydrate();

  // Chat runs run in this process: any still `live` from before a restart can never end (B3).
  const orphaned = closeOrphanedChatRuns(runtime.rawDb, Date.now()) + closePhantomChatRun(runtime.rawDb, Date.now());
  if (orphaned > 0) cortexLog("info", "server", "closed chat runs left live by a restart", { count: orphaned });

  // Delegated (peer bot) child runs store their events through the same ingest service as every other run.
  const delegationIngest = await Effect.runPromise(CortexIngestService.pipe(Effect.provide(runtime.ingestLayer)));

  // One Log (G8) Step 2a: mirror pre-existing chat history into session_entries once (db backup first; a marker makes reruns free).
  const oneLog = backfillOneLog(runtime.rawDb, { dbPath: resolvedConfig.dbPath });
  if (oneLog.status !== "already-backfilled") cortexLog("info", "storage", `one-log backfill: ${oneLog.status}`, { ...oneLog });
  const chatSessionService = new ChatSessionService(runtime.rawDb, {
    ingestLayer: runtime.ingestLayer,
    dataDir: storage.placement.dir,
  });
  // Chat turns paused on a durable approval gate before a restart: list them again (desk + chat).
  chatSessionService.approvals.restore();
  sweepStaleSessionScratchDirs(() => chatSessionService.listSessions().map((s) => s.sessionId));

  // Goal segments, schedule fires and loop ticks run as detached streamed turns in this shared buffer,
  // so the open chat shows them live and a reload re-attaches (chat-detached-run.ts).
  const detachedTurns = new DetachedTurns();
  installBotWorkerDetachedTurns(detachedTurns);
  installBotWorkerStreamBroadcaster(createBridgeWorkerStreamBroadcaster(bridgeSvc));
  const runDetached = makeDetachedRunner(chatSessionService, detachedTurns);

  // Cron, heartbeat and manual "Run now" runs end in the same single post-run handler Reflex delivery uses.
  runtime.gateway.attachRunDelivery(makeGatewayRunDeliverySink(runtime.rawDb, (sessionId, message) => runDetached(sessionId, message)));

  // Supervise all enabled Cortex Reflexes (schedules, pollers, watches, sockets, webhooks, metrics, events)
  const reflexSupervisor = new ReflexRuntimeSupervisor(runtime.rawDb, {
    scheduleDbPath:
      resolvedConfig.dbPath === ":memory:"
        ? ":memory:"
        : join(dirname(resolvedConfig.dbPath), "reflex-schedules.db"),
    runStorePath:
      resolvedConfig.dbPath === ":memory:"
        ? ":memory:"
        : join(dirname(resolvedConfig.dbPath), "reflex-runs.db"),
    env: env.raw,
    fireTrigger: (autonomicId, prompt, meta) =>
      runtime.gateway.fireTrigger(autonomicId, prompt, {}, {
        ...(meta.runContext ? { runContext: meta.runContext } : {}),
        ...(meta.modelOverride !== undefined ? { modelOverride: meta.modelOverride } : {}),
        ...(meta.effortOverride !== undefined ? { effortOverride: meta.effortOverride } : {}),
        ...(meta.workspaceOverride !== undefined ? { workspaceOverride: meta.workspaceOverride } : {}),
        ...(meta.delivery ? { delivery: meta.delivery } : {}),
        ...(meta.onRunCompleted ? { onRunCompleted: meta.onRunCompleted } : {}),
      }),
    runSessionTurn: (sessionId, message) => runDetached(sessionId, message),
    onInboxDelivery: (entry) => persistReflexInboxDelivery(entry, { env: env.raw }),
  });
  void reflexSupervisor.start();
  const runReflexLive = (trigger: TriggerRecord, payload: Readonly<Record<string, unknown>>) =>
    reflexSupervisor.dispatchStimulus({
      id: mintStimulusId("manual"),
      triggerId: trigger.id,
      autonomicId: trigger.autonomicId,
      transport: "manual",
      eventName: trigger.config.eventName?.trim() || "reflex.manual",
      payload,
      receivedAt: Date.now(),
      tokensUsed: 0,
    });

  // Reactive Bot Worker suspend & wake via WaitService.deliverEvent + WakeupBoundary (Item 212).
  const workerWakeup = makeBotWorkerWakeupService({
    db: runtime.rawDb,
    runHomeChatTurn: (sessionId, message) => runDetached(sessionId, message),
    onPeerWakeTurnEnded: (botId, peerMessageId, turnResult) =>
      deliverPlainAnswerAsPeerReply(runtime.rawDb, botId, peerMessageId, turnResult),
  });
  installBotWorkerWakeupService(workerWakeup);
  // `peer.send` / `peer.reply` wakes and `worker.message` directives run a real chat turn through the same detached runner.
  installPeerTurnRunner((sessionId, message) => runDetached(sessionId, message));
  installBotWorkerTurnRunner((sessionId, message) => runDetached(sessionId, message));
  // Wakes queued before a restart (paused or busy recipients) go out now.
  void workerWakeup.drainAllQueuedWakes().catch((err) => {
    cortexLog("warn", "server", "startup drain of queued wakes failed", { error: String(err) });
  });

  const chatGoalService = new ChatGoalService(runtime.rawDb, runDetached);
  chatGoalService.recoverOnBoot();
  chatSessionService.attachGoalSource((id) => {
    const g = chatGoalService.get(id)?.goal;
    return g ? { status: g.status, objective: g.objective } : null;
  });

  // A goal owns its session: scheduled fires skip (recorded as skipped:busy) instead of racing it.
  const chatScheduleService = new ChatScheduleService(runtime.rawDb, (id, msg) => {
    if (chatGoalService.activeGoal(id)) throw new ChatSessionBusyError(id);
    return runDetached(id, msg);
  });
  chatScheduleService.start();

  // Agent `session-control` proposals: the tool only records them; Apply goes through these services.
  const chatProposalService = new ChatProposalService(
    runtime.rawDb,
    createProposalHost(runtime.rawDb, chatSessionService, chatScheduleService, chatGoalService),
  );
  chatSessionService.attachSessionControl(chatProposalService);

  // Memory studio: one `agent.memory()` handle per inspected agent, disposed on exit.
  const memoryInspector = new MemoryInspector();
  const agentSkillsService = new AgentSkillsService(memoryInspector, defaultRefineAgent, (agentId, events) =>
    recordSkillControlEvents(runtime.rawDb, agentId, events),
  );
  const evalRunService = new EvalRunService({
    db: runtime.rawDb,
    storeLayer: runtime.storeLayer,
    runnerLayer: runtime.runnerLayer,
  });

  // Cached chat agents can hold MCP docker containers; tear them down on exit.
  let speechSupervisorRef: { stop: () => void } | undefined;
  let appRef: { stop: (closeActiveConnections?: boolean) => unknown } | undefined;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      speechSupervisorRef?.stop();
      chatScheduleService.dispose();
      chatGoalService.dispose();
      void Promise.allSettled([
        chatSessionService.disposeAll(),
        memoryInspector.disposeAll(),
        // Background commands run in their own process group: Ctrl-C and this server's exit do not reach them.
        runtime.processes.stopAll(),
        runtime.hub.stop(),
        Promise.resolve().then(() => appRef?.stop(true)),
      ]).finally(() => process.exit(0));
    });
  }

  // DNS-rebinding wall, cross-site check and access token for /api/* and /ws/* (request-guard.ts);
  // runs before routing, WS upgrades included.
  // A loopback Origin passes only on this server's port, CORTEX_UI_PORT or the CORTEX_URL port.
  const guardFor = (port: number): RequestGuardConfig => ({ ...guardConfigFromEnv(env.raw, port), ...(token ? { token } : {}) });
  let guard = guardFor(resolvedConfig.port);
  // Opt-in supervisor for a local Speaches container (services/voice/speech-supervisor.ts); inert until the user turns it on.
  const voiceSettings = new VoiceSettingsStore(dirname(resolvedConfig.dbPath));
  // Loopback bind or an access token: this Cortex may run docker and bind local ports for OAuth sign-in.
  const localActionsAllowed = isLoopbackHost(resolveCortexHostname(config.hostname, env.raw)) || token !== undefined;
  const speechSupervisor = createSpeechSupervisor({ settings: voiceSettings, docker: execDockerRunner });
  speechSupervisorRef = speechSupervisor;
  // Scope trace reads to `<dataDir>/traces` when storage is explicitly isolated (e.g. temp DBs/tests).
  const hasExplicitStorage = config.dataDir !== undefined || config.dbPath !== undefined;
  const scopedTraceDirs = () => traceDirs(hasExplicitStorage ? storage.placement.dir : undefined);
  const runCauseReader = makeRunCauseReader({ dirs: scopedTraceDirs });
  const runFactsReader = makeRunFactsReader({ analyzer: runCauseReader, dirs: scopedTraceDirs });
  const mcpConfig: CortexMcpConfig =
    config.mcp ??
    (env.mcpEnabled ? { enabled: true, scopes: env.mcpScopes } : { enabled: false });
  if (mcpConfig.enabled) {
    const resolvedScopes = mcpConfig.scopes?.includes("write") ? ["read", "write"] : ["read"];
    cortexLog("info", "mcp", `external MCP facade enabled at POST /mcp (scopes: ${resolvedScopes.join(",")})`);
  }
  const mcpServerTester = makeMcpServerTester(runtime.rawDb, defaultMcpProbeDeps);
  const offerStore = createCortexOpOfferStore({
    onEvent: createBridgeOfferBroadcaster(bridgeSvc),
  });
  // One CortexOpDeps shared across all op surfaces: in-chat `cortex` tool, External MCP (`POST /mcp`), and `/api/ops`.
  const opDeps: ExternalMcpDeps = {
    db: runtime.rawDb,
    gateway: runtime.gateway,
    storeLayer: runtime.storeLayer,
    runnerLayer: runtime.runnerLayer,
    runCauseReader,
    runFactsReader,
    inboxOpts: { db: runtime.rawDb, env: env.raw },
    providerKeys,
    ollamaEndpoint,
    memoryInspector,
    testMcpServer: mcpServerTester,
    getConnectedMcpServerNames: () => chatSessionService.connectedMcpServerNames(),
    offerStore,
    ingest: delegationIngest,
    stopAgentProcess: (agentId) => runtime.gateway.stopProcess(agentId),
    agentRemoved: (agentId) => runtime.gateway.agentRemoved(agentId),
    setAgentSkillMode: async (agentId, skillName, mode) => {
      const res = await agentSkillsService.setMode(agentId, skillName, mode);
      if (!res.ok) return { ok: false as const, error: res.error };
      return { ok: true as const, agentId, name: skillName, mode };
    },
    runEvalCase: async (caseId, overrides) => {
      const evalCase = getCase(runtime.rawDb, caseId);
      if (!evalCase) return { ok: false as const, error: `eval case "${caseId}" not found.` };
      const started = evalRunService.startBatch({
        kind: "case",
        setId: evalCase.setId,
        caseIds: [caseId],
        changes: {
          ...(overrides?.provider ? { provider: overrides.provider } : {}),
          ...(overrides?.model ? { model: overrides.model } : {}),
          ...(overrides?.strategy ? { strategy: overrides.strategy } : {}),
          ...(overrides?.maxIterations !== undefined ? { maxIterations: overrides.maxIterations } : {}),
        },
        concurrency: 1,
      });
      return { ok: true as const, batchId: started.batchId };
    },
  };
  chatSessionService.attachCortexOps(opDeps);
  runtime.gateway.attachCortexOps(opDeps);
  // Ops API credentials: run tokens (minted per run, memory only), the 0600 user token file, CORTEX_TOKEN.
  const userTokenFile = ensureUserTokenFile(storage.placement.dir);
  if (!userTokenFile.ok) cortexLog("warn", "ops-token", `user token file not usable, only CORTEX_TOKEN and run tokens are accepted: ${userTokenFile.reason}`);
  const runTokens = createRunTokenService({
    operatorTokens: () => [...(userTokenFile.ok ? [userTokenFile.token] : []), ...(token ? [token] : [])],
  });
  // A chat turn's shell gets a run token minted at turn start and revoked in its `finally` (run-shell-lease.ts).
  // The URL is read when a turn starts, after `app` is listening.
  const shellCredentials = {
    tokens: runTokens,
    cortexUrl: () => cortexListenDisplayUrl(app.server?.port ?? resolvedConfig.port),
  };
  chatSessionService.attachRunShellCredentials(shellCredentials);
  runtime.gateway.attachRunShellCredentials(shellCredentials);
  runtime.attachRunShellCredentials(shellCredentials);
  const app = new Elysia()
    .onRequest(({ request }) => guardRequest(request, guard))
    .use(healthRouter)
    .use(providerKeysRouter(providerKeys))
    .use(judgmentRouter(providerKeys))
    .use(ollamaSettingsRouter(ollamaEndpoint))
    .use(voiceRouter({ settings: voiceSettings, keys: providerKeys, supervisor: speechSupervisor, allowDocker: localActionsAllowed }))
    // One `.use` for two routers: this chain is at the compiler's type-depth limit.
    .use(new Elysia().use(capabilitiesRouter).use(strategyConflictRouter))
    // One diagnosis cache feeds the run view's cause card and the failure dashboard (`/api/runs/failures`).
    .use(
      new Elysia()
        .use(runsRouter(runtime.storeLayer, runtime.runnerLayer, runCauseReader, undefined, (request) => savedRunDefaults(runtime.rawDb, request), runtime.gateway))
        .use(runFailuresRouter(runFactsReader))
        .use(runDelegationsRouter(runtime.rawDb)),
    )
    .use(
      agentConfigSourceRouter(runtime.storeLayer, {
        savedMcpServers: () => listMcpServers(runtime.rawDb).map((r) => ({ id: r.server_id, name: r.name })),
        variablesDb: runtime.rawDb,
      }),
    )
    .use(messagesRouter(runtime.rawDb))
    .use(agentsRouter(runtime.rawDb, runtime.gateway))
    .use(gatewayRouter(runtime.rawDb, runtime.gateway, new ChannelCredentials(providerKeys), { hub: runtime.hub }))
    .use(channelHubRouter(runtime.rawDb, runtime.hub, new ChannelCredentials(providerKeys)))
    .use(webhookChannelRouter(runtime.rawDb, new ChannelCredentials(providerKeys), { hub: runtime.hub }))
    .use(toolsRouter(runtime.storeLayer, runtime.rawDb, () => chatSessionService.connectedMcpSummary()))
    // One `.use` for three routers (type-depth limit); OAuth sign-in binds a local port, so the same rule as docker.
    .use(
      new Elysia()
        .use(mcpServersRouter(runtime.rawDb))
        .use(mcpOAuthRouter(runtime.rawDb, { allowLocalAuth: localActionsAllowed }))
        .use(connectorsRouter(runtime.rawDb)),
    )
    .use(skillsRouter(runtime.storeLayer, runtime.rawDb))
    .use(modelsRouter)
    .use(modelThroughputRouter(runtime.rawDb))
    // One `.use` for three routers: this chain is at the compiler's type-instantiation depth limit (TS2589).
    .use(new Elysia().use(modelInsightsRouter(runtime.rawDb)).use(costsRouter(runtime.rawDb)).use(budgetsRouter(runtime.rawDb)).use(preferencesRouter(runtime.rawDb)))
    .use(crashedRunsRouter(runtime.rawDb, runtime.runnerLayer))
    .use(chatRouter(chatSessionService, chatScheduleService, chatGoalService, chatProposalService, new ChatBtwService(runtime.rawDb), detachedTurns, (id) => getGatewayAgent(runtime.rawDb, id), (runId) => runStartedByCortex(runtime.rawDb, runId), async (sessionId, patch) => { await syncHomeChatPatchToBot(runtime.rawDb, runtime.gateway, sessionId, patch); }, (request) => savedRunDefaults(runtime.rawDb, request), runtime.rawDb))
    .use(loopStoppedRunsRouter(runtime.rawDb, runtime.runnerLayer))
    .use(chatResumeRoute(chatSessionService, detachedTurns))
    // One `.use` for two routers (type-depth limit).
    .use(
      new Elysia()
        .use(chatApprovalStartRoute(chatSessionService, detachedTurns))
        .use(
          chatSteerRoute(chatSessionService, {
            countActiveWorkers: (sessionId) => {
              const session = chatSessionService.getSession(sessionId);
              const botId = typeof session?.agentConfig?.botId === "string" ? session.agentConfig.botId : undefined;
              if (!botId) return 0;
              const listed = listBotWorkers(runtime.rawDb, botId);
              return listed.ok ? listed.workers.filter((w) => w.status === "running" || w.status === "waiting").length : 0;
            },
            countActiveProcesses: async (sessionId) => {
              const session = chatSessionService.getSession(sessionId);
              const botId = typeof session?.agentConfig?.botId === "string" ? session.agentConfig.botId : undefined;
              const running = await runtime.processes.list({ status: "running" });
              return running.filter(
                (p) =>
                  p.sessionId === sessionId ||
                  (botId !== undefined && p.botId === botId) ||
                  (!p.sessionId && !p.botId),
              ).length;
            },
            startWakeTurn: (sessionId, text) => {
              if (chatSessionService.isBusy(sessionId) || detachedTurns.running(sessionId)) {
                return { started: false };
              }
              void runDetached(sessionId, text).catch(() => {});
              return { started: true };
            },
          }),
        ),
    )
    // One `.use` for two routers (type-depth limit).
    .use(new Elysia().use(chatModeRoute(chatSessionService)).use(chatConfigReplaceRoute(chatSessionService)))
    .use(chatPlanRoute(chatSessionService))
    .use(memoryRouter(memoryInspector, runtime.rawDb))
    .use(
      agentSkillsRouter(
        agentSkillsService,
        runtime.rawDb,
      ),
    )
    // One `.use` for both: the root chain is at the type-instantiation depth limit (TS2589).
    .use(new Elysia().use(promptRouter(runtime.rawDb)).use(toolsetRouter(runtime.rawDb)).use(variablesRouter(runtime.rawDb)))
    .use(templateResolveRouter())
    // One `.use` for three routers (type-depth limit). Saved eval cases (`api/evals.ts`) + read-only Bot Inbox (`api/bot-inbox.ts`).
    .use(
      new Elysia()
        .use(workspaceRouter(runtime.rawDb))
        .use(evalsRouter(runtime.rawDb, runtime.storeLayer, runtime.runnerLayer))
        .use(botInboxRouter({ db: runtime.rawDb, env: env.raw }))
        .use(
          autonomicsRouter(
            runtime.rawDb,
            runtime.gateway,
            { db: runtime.rawDb, env: env.raw },
            (sessionId, config) => chatSessionService.updateSessionConfig(sessionId, config),
            {
              ingest: delegationIngest,
              workerContinuity: {
                resolveChildHandle: (worker) =>
                  worker.subAgentId
                    ? chatSessionService.turnStops.steering.findLiveChild(worker.subAgentId)?.handle
                    : undefined,
                steerWorkerSession: (sessionId, text) => chatSessionService.turnStops.steering.steer(sessionId, text),
                runSeededContinuation: (worker, message) => {
                  if (chatSessionService.isBusy(worker.sessionId) || detachedTurns.running(worker.sessionId)) {
                    return { started: false };
                  }
                  void runDetached(worker.sessionId, message)
                    .then(() => {
                      updateBotWorkerRuntimeState(runtime.rawDb, worker.parentBotId, worker.id, { status: "completed" });
                      emitResourceChanged("bot-workers", "complete", worker.parentBotId);
                      emitResourceChanged("autonomics", "update", worker.parentBotId);
                    })
                    .catch(() => {
                      updateBotWorkerRuntimeState(runtime.rawDb, worker.parentBotId, worker.id, { status: "failed" });
                      emitResourceChanged("bot-workers", "fail", worker.parentBotId);
                      emitResourceChanged("autonomics", "update", worker.parentBotId);
                    });
                  return { started: true };
                },
              },
            },
          ),
        )
        .use(
          triggersRouter(runtime.rawDb, { db: runtime.rawDb, env: env.raw }, {
            onStimulus: reflexSupervisor.onStimulus,
            onTriggersChanged: () => {
              void reflexSupervisor.sync();
            },
            runTrigger: runReflexLive,
          }),
        )
        .use(
          reflexesRouter(runtime.rawDb, { db: runtime.rawDb, env: env.raw }, {
            onStimulus: reflexSupervisor.onStimulus,
            onTriggersChanged: () => {
              void reflexSupervisor.sync();
            },
            runTrigger: runReflexLive,
          }),
        )
        .use(processesRouter(runtime.processes))
        .use(trustRouter(opDeps))
        .use(externalMcpRouter({ config: mcpConfig, deps: opDeps }))
        .use(opsRouter({ tokens: runTokens, deps: opDeps, offers: offerStore, hasAccessToken: token !== undefined })),
    )
    .ws("/ws/ingest", {
      maxPayloadLength: INGEST_MAX_BYTES,
      open() {
        cortexLog("info", "ingest-ws", "ingest client connected");
      },
      close() {
        cortexLog("info", "ingest-ws", "ingest client disconnected");
      },
      message(ws, raw) {
        handleIngestMessage(ws.raw, raw, runtime.ingestLayer);
      },
    })
    .ws("/ws/live/:agentId", {
      upgrade({ params, query }) {
        const p = params as Record<string, string | undefined>;
        const agentId = p.agentId ?? p.agentid;
        return {
          agentId,
          runId: query.runId,
        };
      },
      open(ws) {
        const live = ws as unknown as ElysiaWS<LiveWsData>;
        handleLiveOpen(live, bridgeSvc);
        if (live.data.runId) {
          void replayRunEvents(live, runtime.storeLayer, runtime.bridgeLayer);
        }
      },
      close(ws) {
        handleLiveClose(ws as unknown as ElysiaWS<LiveWsData>, bridgeSvc);
      },
    })
    // Serve static assets from the built UI (JS, CSS, fonts, images, etc.)
    // Must come before the SPA fallback route so asset requests are matched first.
    .get("/_app/*", async ({ params, set }) => {
      if (!resolvedConfig.staticAssetsPath) {
        set.status = 404;
        return "Cortex UI not built. Run: cd apps/cortex/ui && bun run build";
      }
      const root = resolvePath(resolvedConfig.staticAssetsPath, "_app");
      const asset = resolvePath(root, params["*"] ?? "");
      if (asset === root || !asset.startsWith(root + sep)) {
        set.status = 404;
        return "Asset not found";
      }
      const file = Bun.file(asset);
      if (!(await file.exists())) {
        set.status = 404;
        return "Asset not found";
      }
      return file;
    })
    .get("/*", async ({ set, params }) => {
      if (resolvedConfig.staticAssetsPath) {
        // Root static files of the built UI (favicon, icons, manifest) are real files, not SPA routes.
        const root = resolvePath(resolvedConfig.staticAssetsPath);
        const asset = resolvePath(root, params["*"] ?? "");
        if (asset !== root && asset.startsWith(root + sep) && /\.[a-z0-9]+$/i.test(asset)) {
          const file = Bun.file(asset);
          if (await file.exists()) return file;
        }
        return Bun.file(`${resolvedConfig.staticAssetsPath}/index.html`);
      }
      set.status = 404;
      return "Cortex UI not built. Run: cd apps/cortex/ui && bun run build";
    });

  appRef = app;
  // Loopback unless the caller opts in (listen-host.ts); a non-loopback bind requires CORTEX_TOKEN (bindRefusal).
  const hostname = resolveCortexHostname(config.hostname, env.raw);

  // Bun’s default idleTimeout (~10s) drops connections that send no response bytes yet — e.g. long MCP
  // `refresh-tools` (docker pull / handshake). Node’s Vite proxy then logs "socket hang up". 0 disables.
  app.listen(
    { port: resolvedConfig.port, hostname, idleTimeout: 0, maxRequestBodySize: MAX_REQUEST_BODY_BYTES },
    () => {
      // Port 0 (tests, embedders): the loopback origin allowlist and banner need the port actually bound.
      const bound = app.server?.port;
      if (bound !== undefined && bound !== resolvedConfig.port) guard = guardFor(bound);
      const listenUrl = cortexListenDisplayUrl(bound ?? resolvedConfig.port);
      if (!env.spawnedByRax) {
        cortexBanner(`\n◈ CORTEX running at ${listenUrl}\n`);
        cortexLog(
          "info",
          "server",
          "logging: set CORTEX_LOG=debug for per-event ingest + WS details (default is info)",
        );
      }
      if (!isLoopbackHost(hostname)) {
        cortexLog(
          "warn",
          "server",
          `listening on ${hostname}: other machines can reach this Cortex; every request needs the access token (CORTEX_TOKEN)`,
        );
      }
    },
  );

  speechSupervisor.start();

  const displayUrl = cortexListenDisplayUrl(app.server?.port ?? resolvedConfig.port);
  if (resolvedConfig.openBrowser) {
    // argv, never a shell string: `displayUrl` derives from CORTEX_URL.
    const { execFile } = await import("node:child_process");
    const platform = process.platform;
    const [file, args]: [string, string[]] =
      platform === "darwin" ? ["open", [displayUrl]] : platform === "win32" ? ["cmd", ["/c", "start", "", displayUrl]] : ["xdg-open", [displayUrl]];
    execFile(file, args, () => undefined);
  }

  return {
    hostname: app.server?.hostname ?? hostname,
    port: app.server?.port ?? resolvedConfig.port,
    runTokens,
    stop: async () => {
      speechSupervisor.stop();
      await reflexSupervisor.stop();
      chatScheduleService.dispose();
      chatGoalService.dispose();
      await chatSessionService.disposeAll();
      await memoryInspector.disposeAll();
      await runtime.hub.stop();
      await runtime.processes.stopAll(); // after the agents that can start one
      await app.stop(true);
      installBotWorkerWakeupService(null);
      installPeerTurnRunner(null);
      installBotWorkerTurnRunner(null);
      installOllamaEndpointStore(null); // restores the env the server started with
    },
  };
}

/** A started Cortex server: where it listens, and how to shut it down (tests, embedders). */
export interface StartedCortexServer {
  /** The bound interface (`127.0.0.1` unless opted in via `hostname` / `CORTEX_HOST`). */
  readonly hostname: string;
  readonly port: number;
  /** Mints and revokes the per-run tokens the ops API (`/api/ops`) accepts. */
  readonly runTokens: RunTokenService;
  /** Stop listening and dispose chat agents, schedules and goals. */
  readonly stop: () => Promise<void>;
}

if (import.meta.main) {
  const entryEnv = cortexEnv();
  const staticFromEnv = entryEnv.staticPath;
  const argv = process.argv.slice(2);
  let cliMcp = false;
  let cliMcpScopesRaw: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mcp") {
      cliMcp = true;
    } else if (arg === "--mcp-scopes" && i + 1 < argv.length) {
      cliMcpScopesRaw = argv[i + 1];
      i += 1;
    } else if (arg?.startsWith("--mcp-scopes=")) {
      cliMcpScopesRaw = arg.slice("--mcp-scopes=".length);
    }
  }
  const mcpFromCli: CortexMcpConfig | undefined =
    cliMcp || (cliMcpScopesRaw !== undefined && entryEnv.mcpEnabled)
      ? {
          enabled: true,
          scopes: parseCortexMcpScopes(cliMcpScopesRaw ?? entryEnv.raw.CORTEX_MCP_SCOPES),
        }
      : undefined;
  startCortexServer({
    ...defaultCortexConfig,
    port: entryEnv.port,
    openBrowser: entryEnv.openBrowser,
    // Honor explicit env override; otherwise startCortexServer auto-resolves to ../ui/build.
    ...(staticFromEnv ? { staticAssetsPath: staticFromEnv } : {}),
    ...(mcpFromCli ? { mcp: mcpFromCli } : {}),
  });
}
