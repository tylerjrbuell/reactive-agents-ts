/**
 * Client-side listener for typed `cortex.resource.changed` WebSocket invalidation
 * events with per-resource debouncing so mutation bursts coalesce into a single refresh.
 */

/** Live WebSocket message `type` emitted by the Cortex server on resource mutations. */
export const CORTEX_RESOURCE_CHANGED_TYPE = "cortex.resource.changed";

/** Canonical resource names invalidated by `cortex.resource.changed`. */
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
  "notifications",
] as const;

/** Union of valid resource names. */
export type CortexResourceName = (typeof CORTEX_RESOURCE_NAMES)[number];

/** Parsed payload of a `cortex.resource.changed` event. */
export interface CortexResourceChangedEvent {
  readonly resource: CortexResourceName;
  readonly action?: string;
  readonly id?: string;
  /** Structured extras some resources carry (`notifications` / `bot-run-report`). */
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly ts: number;
}

const RESOURCE_SET: ReadonlySet<string> = new Set(CORTEX_RESOURCE_NAMES);

/** Parse and validate a raw WS message as `CortexResourceChangedEvent`; returns `null` otherwise. */
export function parseResourceChangedMessage(raw: unknown): CortexResourceChangedEvent | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== CORTEX_RESOURCE_CHANGED_TYPE) return null;
  const payload = msg.payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.resource !== "string" || !RESOURCE_SET.has(p.resource)) return null;
  const ts = typeof p.ts === "number" && Number.isFinite(p.ts) ? p.ts : Date.now();
  return {
    resource: p.resource as CortexResourceName,
    ...(typeof p.action === "string" ? { action: p.action } : {}),
    ...(typeof p.id === "string" ? { id: p.id } : {}),
    ...(typeof p.detail === "object" && p.detail !== null && !Array.isArray(p.detail) ? { detail: p.detail as Record<string, unknown> } : {}),
    ts,
  };
}

/** Options for {@link createResourceSyncHandler}. */
export interface ResourceSyncOptions {
  readonly handlers?: Partial<Record<CortexResourceName, () => void>>;
  readonly debounceMs?: number;
  readonly onEvent?: (event: CortexResourceChangedEvent) => void;
}

/** Handle returned by {@link createResourceSyncHandler}. */
export interface ResourceSyncHandler {
  /** Consume a raw WS frame; returns `true` if it was a valid `cortex.resource.changed` event. */
  readonly handle: (raw: unknown) => boolean;
  /** Flush any pending debounced refreshes immediately. */
  readonly flush: () => void;
  /** Cancel all pending timers without firing them. */
  readonly dispose: () => void;
}

/**
 * Create a typed, per-resource debounced handler for `cortex.resource.changed`.
 * When WS is offline, callers simply never receive frames and existing per-store
 * refresh/polling paths continue working unchanged.
 */
export function createResourceSyncHandler(opts: ResourceSyncOptions = {}): ResourceSyncHandler {
  const debounceMs = Math.max(0, opts.debounceMs ?? 120);
  const timers = new Map<CortexResourceName, ReturnType<typeof setTimeout>>();
  const latest = new Map<CortexResourceName, CortexResourceChangedEvent>();
  let disposed = false;

  const fire = (resource: CortexResourceName): void => {
    const timer = timers.get(resource);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(resource);
    }
    const event = latest.get(resource);
    latest.delete(resource);
    if (!event) return;
    opts.handlers?.[resource]?.();
    opts.onEvent?.(event);
  };

  return {
    handle(raw: unknown): boolean {
      if (disposed) return false;
      const event = parseResourceChangedMessage(raw);
      if (!event) return false;
      latest.set(event.resource, event);
      const existing = timers.get(event.resource);
      if (existing !== undefined) clearTimeout(existing);
      if (debounceMs === 0) {
        fire(event.resource);
      } else {
        timers.set(
          event.resource,
          setTimeout(() => fire(event.resource), debounceMs),
        );
      }
      return true;
    },

    flush(): void {
      if (disposed) return;
      for (const resource of [...latest.keys()]) {
        fire(resource);
      }
    },

    dispose(): void {
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      latest.clear();
    },
  };
}
