/**
 * Typed WebSocket invalidation event (`cortex.resource.changed`) for live UI sync
 * across REST API, UI actions, Chat tools, and Autonomics mutations.
 *
 * Mirrors the process-level install pattern used by `useToolsetDatabase`,
 * `useVariableDatabase`, `useBudgetDatabase`, and `installProviderKeyStore`.
 */
import type { Context } from "effect";
import { Effect } from "effect";
import type { CortexEventBridge } from "./event-bridge.js";
import { CORTEX_DESK_LIVE_AGENT_ID, type CortexLiveMessage } from "../types.js";

/** Live WebSocket message `type` emitted whenever a shared Cortex resource mutates. */
export const CORTEX_RESOURCE_CHANGED_TYPE = "cortex.resource.changed";

/** Canonical resource names carried by `cortex.resource.changed`. */
export const CORTEX_RESOURCE_NAMES = [
  "settings",
  "autonomics",
  "bot-workers",
  "chat",
  "mcp",
  "runs",
  "inbox",
  "lab",
  "skills",
  "evals",
  "memory",
  "approvals",
  "interactions",
  "budgets",
  "processes",
  "trust",
  "notifications",
] as const;

/** Union of resource names invalidated over WS. */
export type CortexResourceName = (typeof CORTEX_RESOURCE_NAMES)[number];

/** Payload carried inside `CortexLiveMessage.payload` for `cortex.resource.changed`. */
export interface CortexResourceChangedPayload {
  readonly resource: CortexResourceName;
  readonly action?: string;
  readonly id?: string;
  /** Structured extra for `notifications` events (e.g. a Bot run report: `botId`, `sessionId`, `runId`, `status`). */
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly ts: number;
}

/** Emitter callback invoked after a shared backend mutation succeeds. */
export type ResourceChangeEmitter = (
  resource: CortexResourceName,
  action?: string,
  id?: string,
  detail?: Readonly<Record<string, unknown>>,
) => void;

let installedEmitter: ResourceChangeEmitter | null = null;
const listeners = new Set<ResourceChangeEmitter>();

/** Install (or clear with `null`) the process-wide `cortex.resource.changed` emitter. */
export function installResourceEventEmitter(emitter: ResourceChangeEmitter | null): void {
  installedEmitter = emitter;
}

/** Subscribe a secondary in-process listener (e.g. `ReflexRuntimeSupervisor`) to resource mutations. */
export function addResourceChangeListener(listener: ResourceChangeEmitter): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Emit a typed `cortex.resource.changed` invalidation event.
 * Safe no-op when no emitter is installed; never throws so mutations cannot fail on WS delivery.
 */
export function emitResourceChanged(
  resource: CortexResourceName,
  action?: string,
  id?: string,
  detail?: Readonly<Record<string, unknown>>,
): void {
  if (installedEmitter) {
    try {
      installedEmitter(resource, action, id, detail);
    } catch {
      /* WS fan-out must never fail a committed mutation */
    }
  }
  for (const listener of listeners) {
    try {
      listener(resource, action, id, detail);
    } catch {
      /* secondary listener errors must never fail a committed mutation */
    }
  }
}

/** Build a `ResourceChangeEmitter` backed by `CortexEventBridge` on the desk broadcast channel. */
export function createBridgeResourceEmitter(
  bridge: Context.Tag.Service<CortexEventBridge>,
): ResourceChangeEmitter {
  return (resource, action, id, detail) => {
    const ts = Date.now();
    const payload: CortexResourceChangedPayload = {
      resource,
      ...(action !== undefined ? { action } : {}),
      ...(id !== undefined ? { id } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ts,
    };
    const msg: CortexLiveMessage = {
      v: 1,
      ts,
      agentId: CORTEX_DESK_LIVE_AGENT_ID,
      runId: "resource-changed",
      source: "eventbus",
      type: CORTEX_RESOURCE_CHANGED_TYPE,
      payload: { ...payload },
    };
    Effect.runFork(bridge.broadcast(CORTEX_DESK_LIVE_AGENT_ID, msg));
  };
}
