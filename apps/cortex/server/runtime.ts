import { Effect, Layer, Scope } from "effect";
import { dirname } from "node:path";
import type { Database } from "bun:sqlite";
import { makeBackgroundProcessService } from "@reactive-agents/tools";
import { openDatabase } from "./db/schema.js";
import { CortexIngestServiceLive, CortexIngestService } from "./services/ingest-service.js";
import { CortexEventBridge, CortexEventBridgeLive } from "./services/event-bridge.js";
import { CortexStoreServiceLive } from "./services/store-service.js";
import { makeCortexRunnerServiceLive, CortexRunnerService } from "./services/runner-service.js";
import type { RunShellCredentials } from "./services/run-shell-lease.js";
import { GatewayProcessManager, gatewayConfigToBuildParams } from "./services/gateway-process-manager.js";
import { ChannelHub } from "./services/channel-hub.js";
import {
  BackgroundProcessRegistry,
  installBackgroundProcessRegistry,
} from "./services/background-process-registry.js";
import type { CortexConfig } from "./types.js";

export interface CortexRuntime {
  readonly db: Database;
  readonly ingestLayer: Layer.Layer<CortexIngestService>;
  readonly bridgeLayer: Layer.Layer<CortexEventBridge>;
  readonly storeLayer: ReturnType<typeof CortexStoreServiceLive>;
  readonly runnerLayer: Layer.Layer<CortexRunnerService>;
  /** Raw DB reference for routers that need direct query access (agents, etc.) */
  readonly rawDb: Database;
  /** Gateway process manager — owns lifecycle of all scheduled agents */
  readonly gateway: GatewayProcessManager;
  /** The channel hub: one framework channel router for every configured channel */
  readonly hub: ChannelHub;
  /** Single source of truth for active & recent background processes */
  readonly processes: BackgroundProcessRegistry;
  /** Give desk runs a run-token source for their shell (`desk-run-shell.ts`); set once at startup. */
  readonly attachRunShellCredentials: (credentials: RunShellCredentials) => void;
}

export function createCortexRuntime(config: CortexConfig): CortexRuntime {
  const db = openDatabase(config.dbPath);
  // Materialize one shared bridge service instance and re-provide it everywhere.
  // This prevents split-brain subscriber maps between live WS handlers and ingest broadcasts.
  const bridgeService = Effect.runSync(
    CortexEventBridge.pipe(Effect.provide(CortexEventBridgeLive)),
  );
  const bridgeLayer = Layer.succeed(CortexEventBridge, bridgeService);
  const ingestLayer = CortexIngestServiceLive(db).pipe(
    Layer.provide(bridgeLayer),
  ) as Layer.Layer<CortexIngestService>;
  const storeLayer = CortexStoreServiceLive(db);
  // Materialize ONE shared runner instance and re-provide it everywhere (same
  // pattern as the bridge above). The runner's `activeRef` registry — the map of
  // in-flight desk runs — is in-memory state. If `runnerLayer` were a plain
  // un-materialized Layer, every `Effect.provide(runnerLayer)` (one per HTTP
  // request) would rebuild the service with a fresh empty registry, so
  // POST /:runId/pause|stop|resume could never find the agent that POST /api/runs
  // started in a different instance — controls would silently no-op.
  // The runner's shell token source is attached after the ops API exists (`attachRunShellCredentials`),
  // so it reads the holder at each run start.
  let shellCredentials: RunShellCredentials | undefined;
  const runnerService = Effect.runSync(
    CortexRunnerService.pipe(
      Effect.provide(
        makeCortexRunnerServiceLive({
          db,
          ...(config.dataDir !== undefined
            ? { dataDir: config.dataDir }
            : config.dbPath !== ":memory:"
              ? { dataDir: dirname(config.dbPath) }
              : {}),
          credentials: () => shellCredentials,
        }).pipe(
          Layer.provide(Layer.merge(storeLayer, ingestLayer)),
        ),
      ),
    ),
  );
  const runnerLayer = Layer.succeed(CortexRunnerService, runnerService);

  const gateway = new GatewayProcessManager(db, ingestLayer);
  // Not started here: `startCortexServer` attaches it to the gateway and starts it (a bare runtime in a test hosts nothing).
  const hub = new ChannelHub({ db, ingestLayer, toBuildParams: gatewayConfigToBuildParams });
  // One background process service for the server's lifetime; every shell agent gets its owner's view of
  // it (`processes.viewFor`), so evicting or rebuilding an agent leaves its processes running. The scope
  // is never closed: its only finalizer is `stopAll`, which shutdown calls through the registry.
  const processes = new BackgroundProcessRegistry();
  processes.attachService(
    Effect.runSync(
      Effect.flatMap(Scope.make(), (scope) =>
        makeBackgroundProcessService({ onExit: (event) => void processes.recordCompleted(event) }).pipe(Scope.extend(scope)),
      ),
    ),
  );
  installBackgroundProcessRegistry(processes);

  return {
    db, ingestLayer, bridgeLayer, storeLayer, runnerLayer, rawDb: db, gateway, hub, processes,
    attachRunShellCredentials: (credentials) => {
      shellCredentials = credentials;
    },
  };
}
