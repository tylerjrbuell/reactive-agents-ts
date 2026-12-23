/**
 * Shared test fixture factory for `CortexOpDeps` across Cortex server tests.
 */
import { rmSync } from "node:fs";
import { Effect, Layer, Option } from "effect";
import { openDatabase } from "../../db/schema.js";
import type { CortexDb } from "../../db/toolset-queries.js";
import type { CortexOpDeps } from "../../ops/types.js";
import type { AutonomicsGateway } from "../../services/autonomics.js";
import type { OllamaEndpointStore } from "../../services/ollama-cloud.js";
import { ProviderKeyStore } from "../../services/provider-key-store.js";
import { CortexRunnerService } from "../../services/runner-service.js";
import { CortexStoreService } from "../../services/store-service.js";
import { tmpDir } from "./tmp-db.js";

/** Build a lightweight in-memory `CortexOpDeps` fixture for unit/contract tests. */
export function makeTestCortexOpDeps(overrides?: Partial<CortexOpDeps>): {
  readonly deps: CortexOpDeps;
  readonly db: CortexDb;
  readonly close: () => void;
} {
  const ownsDb = overrides?.db === undefined;
  const db = overrides?.db ?? openDatabase(":memory:");
  const keysDir = overrides?.providerKeys ? undefined : tmpDir("cortex-ops-keys");
  const providerKeys = overrides?.providerKeys ?? new ProviderKeyStore({ dir: keysDir! });
  const ollamaEndpoint: OllamaEndpointStore =
    overrides?.ollamaEndpoint ??
    ({
      get: () => undefined,
      set: () => true,
    } as unknown as OllamaEndpointStore);
  const gateway: AutonomicsGateway = overrides?.gateway ?? {
    listProcesses: () => [],
    startProcess: () => undefined,
    stopProcess: () => undefined,
    agentRemoved: () => undefined,
    triggerNow: async () => ({ error: "disabled-in-test" }),
  };
  const storeLayer =
    overrides?.storeLayer ??
    Layer.succeed(CortexStoreService, {
      getRecentRuns: () => Effect.succeed([]),
      getRunDetail: () => Effect.succeed(Option.none()),
      getRunEvents: () => Effect.succeed([]),
    } as unknown as CortexStoreService["Type"]);
  const runnerLayer =
    overrides?.runnerLayer ??
    Layer.succeed(CortexRunnerService, {
      getActive: () => Effect.succeed(new Map()),
      stop: () => Effect.succeed({ ok: true, stopped: false }),
      start: () => Effect.succeed({ runId: "test-run", agentId: "test-agent" }),
    } as unknown as CortexRunnerService["Type"]);

  const deps: CortexOpDeps = {
    db,
    gateway,
    storeLayer,
    runnerLayer,
    runCauseReader: {
      causeOf: () => Effect.succeed({ available: false as const, reason: "no-trace" as const }),
      traceFileOf: () => Effect.succeed(null),
      causeOfTrace: () => Effect.succeed({ available: false as const, reason: "no-trace" as const }),
      analyzeTrace: () => Effect.succeed({ available: false as const, reason: "no-trace" as const }),
    } as unknown as CortexOpDeps["runCauseReader"],
    inboxOpts: { db, env: {} },
    providerKeys,
    ollamaEndpoint,
    ...overrides,
  };

  return {
    deps,
    db,
    close: () => {
      if (ownsDb) db.close();
      if (keysDir) rmSync(keysDir, { recursive: true, force: true });
    },
  };
}
