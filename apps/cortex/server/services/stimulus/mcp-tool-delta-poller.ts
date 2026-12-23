/**
 * 5th Generic Stimulus Ingress Transport: `McpToolDeltaPoller`.
 *
 * Connector-agnostic zero-token poller that invokes a read-only MCP tool on an
 * already-authenticated Cortex MCP server on a schedule (zero webhooks, zero
 * ngrok/tunnels, zero second OAuth, zero LLM tokens on unchanged polls).
 *
 * Reuses `@reactive-agents/gateway` PR #487 automation primitives directly:
 * - `evaluatePrecheck` — deterministic zero-token delta check
 * - `makeCoalesceBuffer` — burst coalescing by dedupe key
 * - `makeAutomationCircuitBreaker` — per-trigger consecutive-failure & rate-cap trip
 *
 * Persists cursors and seen item fingerprints in SQLite `cortex_trigger_cursors`
 * via `readTriggerCursor` / `writeTriggerCursor`.
 */
import * as crypto from "node:crypto";
import { Effect } from "effect";
import {
  evaluatePrecheck,
  makeAutomationCircuitBreaker,
  makeCoalesceBuffer,
  type AutomationCircuitBreaker,
  type CircuitCheckResult,
  type CoalesceBuffer,
  type CoalescedBatch,
} from "@reactive-agents/gateway";
import type { MCPServerConfig } from "@reactive-agents/runtime";
import { cleanupMcpTransport, makeMCPClient } from "@reactive-agents/tools";
import { parseMcpConfig } from "../../db/mcp-queries.js";
import type { AutonomicsDb } from "../autonomics.js";
import { resolveMcpServerRow } from "../connector-resource-discovery.js";
import { toMcpConnectConfig } from "../mcp-connect-config.js";
import { resolveDotPath, type TriggerRecord } from "../triggers-eval.js";
import { readTriggerCursor, writeTriggerCursor } from "./http-delta-poller.js";
import {
  mintStimulusId,
  scrubStimulusOutput,
  type McpPollConfig,
  type Stimulus,
} from "./types.js";

/** Injectable MCP tool invoker for deterministic testing without network/Docker. */
export type McpToolInvoker = (
  config: MCPServerConfig,
  toolName: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export interface McpToolDeltaPollerOptions {
  readonly invokeTool?: McpToolInvoker | undefined;
  readonly onStimulus?: ((stimulus: Stimulus) => void) | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface McpDeltaPollResult {
  readonly ok: boolean;
  readonly notModified: boolean;
  readonly circuitOpen: boolean;
  readonly circuit?: CircuitCheckResult;
  readonly stimuli: readonly Stimulus[];
  readonly coalescedPending: number;
  readonly cursor: string | null;
  readonly snapshotHash: string | null;
  readonly tokensUsed: 0;
  readonly dryRun?: boolean;
  readonly error?: string;
}

const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseToolPayload(raw: unknown): unknown {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed) as unknown;
      } catch {
        return raw;
      }
    }
    return raw;
  }
  if (isPlainRecord(raw) && Array.isArray(raw.content)) {
    const textPart = raw.content.find(
      (c): c is { text: string } => isPlainRecord(c) && typeof c.text === "string",
    );
    if (textPart) return parseToolPayload(textPart.text);
  }
  return raw;
}

function extractItems(body: unknown, itemsPath: string | undefined): readonly Record<string, unknown>[] {
  const parsed = parseToolPayload(body);
  const target =
    itemsPath && itemsPath.trim().length > 0 ? resolveDotPath(parsed, itemsPath) : parsed;
  if (Array.isArray(target)) {
    return target.filter(isPlainRecord);
  }
  if (isPlainRecord(parsed)) {
    for (const key of ["results", "items", "messages", "data", "nodes", "issues", "records"]) {
      const candidate = parsed[key];
      if (Array.isArray(candidate)) return candidate.filter(isPlainRecord);
    }
    return [parsed];
  }
  return [];
}

function stringifyField(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") return val.trim() || undefined;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return undefined;
}

function stripServerPrefix(toolName: string, serverName: string): string {
  const prefix = `${serverName}/`;
  return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
}

function hashFingerprints(fps: readonly string[]): string {
  return crypto.createHash("sha256").update(fps.join("\n")).digest("hex").slice(0, 24);
}

const OWNER_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

/**
 * Normalize MCP tool arguments before invocation.
 * Automatically splits `"owner/repo"` strings into `{ owner, repo }` when a tool
 * config provides a combined slug in `repo`, `repository`, or `resourceId` without
 * an explicit `owner` key.
 */
export function normalizeMcpToolArgs(
  rawArgs: Readonly<Record<string, unknown>> | undefined,
  resourceId?: string,
): Record<string, unknown> {
  const args: Record<string, unknown> = { ...(rawArgs ?? {}) };
  const hasOwner = typeof args.owner === "string" && args.owner.trim().length > 0;
  if (!hasOwner) {
    for (const key of ["repo", "repository"] as const) {
      const val = args[key];
      if (typeof val === "string") {
        const match = OWNER_REPO_RE.exec(val.trim());
        if (match) {
          args.owner = match[1]!;
          args.repo = match[2]!;
          if (key === "repository") delete args.repository;
          return args;
        }
      }
    }
    if (typeof resourceId === "string" && args.repo === undefined) {
      const match = OWNER_REPO_RE.exec(resourceId.trim());
      if (match) {
        args.owner = match[1]!;
        args.repo = match[2]!;
      }
    }
  }
  return args;
}

/** Default live MCP tool invoker using `@reactive-agents/tools` `makeMCPClient`. */
export const defaultMcpToolInvoker: McpToolInvoker = async (
  config: MCPServerConfig,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> => {
  const client = await Effect.runPromise(makeMCPClient);
  const connected = await Effect.runPromise(client.connect(toMcpConnectConfig(config)));
  try {
    const rawName = stripServerPrefix(toolName, connected.name);
    return await Effect.runPromise(client.callTool(connected.name, rawName, args));
  } finally {
    try {
      await Effect.runPromise(client.disconnect(connected.name));
    } catch {
      cleanupMcpTransport(connected.name);
    }
  }
};

/**
 * Connector-agnostic 5th stimulus ingress transport backed by SQLite cursors
 * and `@reactive-agents/gateway` automation primitives.
 */
export class McpToolDeltaPoller {
  private readonly invokeTool: McpToolInvoker;
  private readonly onStimulus: ((stimulus: Stimulus) => void) | undefined;
  private readonly nowMs: () => number;
  private readonly breakers = new Map<string, AutomationCircuitBreaker>();
  private readonly coalescers = new Map<string, CoalesceBuffer<Stimulus>>();

  constructor(private readonly db: AutonomicsDb, opts: McpToolDeltaPollerOptions = {}) {
    this.invokeTool = opts.invokeTool ?? defaultMcpToolInvoker;
    this.onStimulus = opts.onStimulus;
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  private getOrCreateBreaker(
    triggerId: string,
    cfg: McpPollConfig,
  ): Effect.Effect<AutomationCircuitBreaker, never> {
    const existing = this.breakers.get(triggerId);
    if (existing) return Effect.succeed(existing);
    return makeAutomationCircuitBreaker(
      {
        maxConsecutiveFailures:
          cfg.maxConsecutiveFailures !== undefined && cfg.maxConsecutiveFailures > 0
            ? Math.floor(cfg.maxConsecutiveFailures)
            : DEFAULT_MAX_CONSECUTIVE_FAILURES,
        ...(cfg.maxRunsPerHour !== undefined && cfg.maxRunsPerHour > 0
          ? { maxRunsPerHour: Math.floor(cfg.maxRunsPerHour) }
          : {}),
      },
      { nowMs: this.nowMs },
    ).pipe(
      Effect.tap((breaker) =>
        Effect.sync(() => {
          this.breakers.set(triggerId, breaker);
        }),
      ),
    );
  }

  private getOrCreateCoalescer(
    triggerId: string,
    cfg: McpPollConfig,
  ): Effect.Effect<CoalesceBuffer<Stimulus> | null, never> {
    if (!cfg.coalesceWindowMs || cfg.coalesceWindowMs <= 0) {
      return Effect.succeed(null);
    }
    const existing = this.coalescers.get(triggerId);
    if (existing) return Effect.succeed(existing);
    return makeCoalesceBuffer<Stimulus>(
      {
        windowMs: cfg.coalesceWindowMs,
        dedupeKey: triggerId,
        ...(cfg.coalesceMaxBatchSize !== undefined && cfg.coalesceMaxBatchSize > 0
          ? { maxBatchSize: Math.floor(cfg.coalesceMaxBatchSize) }
          : {}),
      },
      { nowMs: this.nowMs },
    ).pipe(
      Effect.tap((buf) =>
        Effect.sync(() => {
          this.coalescers.set(triggerId, buf);
        }),
      ),
    );
  }

  /** Reset a tripped circuit breaker for a trigger. */
  resetCircuit(triggerId: string): Effect.Effect<void, never> {
    const breaker = this.breakers.get(triggerId);
    return breaker ? breaker.reset() : Effect.void;
  }

  /** Inspect current circuit breaker state for a trigger. */
  circuitSnapshot(triggerId: string): Effect.Effect<CircuitCheckResult | null, never> {
    const breaker = this.breakers.get(triggerId);
    return breaker ? breaker.snapshot() : Effect.succeed(null);
  }

  /** Flush any ready coalesced batches for a trigger and emit them to `onStimulus`. */
  flushCoalesced(
    trigger: TriggerRecord,
    opts: { readonly forceAll?: boolean; readonly nowMsOverride?: number } = {},
  ): Effect.Effect<readonly Stimulus[], never> {
    const buf = this.coalescers.get(trigger.id);
    if (!buf) return Effect.succeed([]);
    const self = this;

    return Effect.gen(function* () {
      const batches: readonly CoalescedBatch<Stimulus>[] = opts.forceAll
        ? yield* buf.flushAll()
        : yield* buf.flushReady(opts.nowMsOverride);

      const emitted: Stimulus[] = [];
      for (const batch of batches) {
        if (batch.items.length === 0) continue;
        const first = batch.items[0]!;
        const stimulus: Stimulus =
          batch.items.length === 1 && batch.droppedCount === 0
            ? first
            : {
                id: mintStimulusId("mcp-batch"),
                triggerId: trigger.id,
                autonomicId: trigger.autonomicId,
                transport: "mcp_poll",
                eventName: first.eventName,
                payload: scrubStimulusOutput({
                  coalesced: true,
                  batchSize: batch.items.length,
                  droppedCount: batch.droppedCount,
                  firstTimestampMs: batch.firstTimestampMs,
                  lastTimestampMs: batch.lastTimestampMs,
                  items: batch.items.map((s) => s.payload),
                }),
                receivedAt: self.nowMs(),
                tokensUsed: 0,
              };
        emitted.push(stimulus);
        self.onStimulus?.(stimulus);
      }
      return emitted;
    });
  }

  /**
   * Execute one zero-token poll cycle for an `mcp_poll` trigger.
   * When `dryRun: true`, performs a read-only 0-token Test-Fire without
   * advancing persisted cursors or emitting real stimuli.
   */
  pollOnce(
    trigger: TriggerRecord,
    opts: { readonly dryRun?: boolean } = {},
  ): Effect.Effect<McpDeltaPollResult, never> {
    const dryRun = opts.dryRun === true;
    const self = this;

    return Effect.gen(function* () {
      const cfg: McpPollConfig | undefined = trigger.config.mcpPoll;
      if (!cfg || !cfg.serverId.trim() || !cfg.toolName.trim()) {
        return {
          ok: false,
          notModified: false,
          circuitOpen: false,
          stimuli: [],
          coalescedPending: 0,
          cursor: null,
          snapshotHash: null,
          tokensUsed: 0,
          ...(dryRun ? { dryRun: true } : {}),
          error: "Trigger is missing mcpPoll.serverId or mcpPoll.toolName.",
        };
      }

      const breaker = yield* self.getOrCreateBreaker(trigger.id, cfg);
      if (!dryRun) {
        const allowed = yield* breaker.checkAllowed();
        if (!allowed.allowed) {
          const prev = readTriggerCursor(self.db, trigger.id);
          return {
            ok: false,
            notModified: true,
            circuitOpen: true,
            circuit: allowed,
            stimuli: [],
            coalescedPending: 0,
            cursor: prev?.cursor ?? null,
            snapshotHash: prev?.etag ?? null,
            tokensUsed: 0,
            error: allowed.detail ?? `Circuit breaker open (${allowed.tripReason ?? "tripped"}).`,
          };
        }
      }

      const serverRow = resolveMcpServerRow(self.db, cfg.serverId);
      if (!serverRow || serverRow.enabled === 0) {
        const circuit = dryRun
          ? yield* breaker.snapshot()
          : yield* breaker.recordFailure(0);
        return {
          ok: false,
          notModified: false,
          circuitOpen: !circuit.allowed,
          circuit,
          stimuli: [],
          coalescedPending: 0,
          cursor: null,
          snapshotHash: null,
          tokensUsed: 0,
          ...(dryRun ? { dryRun: true } : {}),
          error: !serverRow
            ? `MCP server "${cfg.serverId}" not found.`
            : `MCP server "${serverRow.name}" is disabled.`,
        };
      }

      let serverConfig: MCPServerConfig;
      try {
        serverConfig = parseMcpConfig(serverRow);
      } catch (err) {
        const circuit = dryRun
          ? yield* breaker.snapshot()
          : yield* breaker.recordFailure(0);
        return {
          ok: false,
          notModified: false,
          circuitOpen: !circuit.allowed,
          circuit,
          stimuli: [],
          coalescedPending: 0,
          cursor: null,
          snapshotHash: null,
          tokensUsed: 0,
          ...(dryRun ? { dryRun: true } : {}),
          error: `Invalid MCP config for "${serverRow.name}": ${scrubStimulusOutput(String(err))}`,
        };
      }

      const prev = readTriggerCursor(self.db, trigger.id);
      const toolArgs: Record<string, unknown> = normalizeMcpToolArgs(cfg.toolArgs, cfg.resourceId);

      const invokeOutcome = yield* Effect.promise(async () => {
        try {
          const value = await self.invokeTool(serverConfig, cfg.toolName, toolArgs);
          return { ok: true as const, value };
        } catch (err) {
          return { ok: false as const, error: scrubStimulusOutput(String(err)) };
        }
      });

      if (!invokeOutcome.ok) {
        const circuit = dryRun
          ? yield* breaker.snapshot()
          : yield* breaker.recordFailure(0);
        return {
          ok: false,
          notModified: false,
          circuitOpen: !circuit.allowed,
          circuit,
          stimuli: [],
          coalescedPending: 0,
          cursor: prev?.cursor ?? null,
          snapshotHash: prev?.etag ?? null,
          tokensUsed: 0,
          ...(dryRun ? { dryRun: true } : {}),
          error: invokeOutcome.error,
        };
      }

      const items = extractItems(invokeOutcome.value, cfg.itemsPath);
      const itemIdPath = cfg.itemIdPath?.trim() || "id";
      const updatedAtPath = cfg.updatedAtPath?.trim();

      const itemEntries = items.map((item) => {
        const itemId = stringifyField(resolveDotPath(item, itemIdPath));
        const updatedAt = updatedAtPath ? stringifyField(resolveDotPath(item, updatedAtPath)) : undefined;
        const fp = `${itemId ?? JSON.stringify(item).slice(0, 80)}::${updatedAt ?? ""}`;
        return { item, itemId, updatedAt, fp };
      });

      const snapshotHash = hashFingerprints(itemEntries.map((e) => e.fp));

      // Zero-token precheck via @reactive-agents/gateway evaluatePrecheck
      const precheck = yield* evaluatePrecheck({
        priorState: prev?.etag ?? null,
        currentState: snapshotHash,
        now: self.nowMs,
      });

      const now = self.nowMs();
      const coalescer = yield* self.getOrCreateCoalescer(trigger.id, cfg);

      if (!precheck.wake) {
        if (!dryRun) {
          writeTriggerCursor(
            self.db,
            {
              triggerId: trigger.id,
              etag: snapshotHash,
              cursor: prev?.cursor ?? null,
              lastItemId: prev?.lastItemId ?? null,
              seenFingerprints: prev?.seenFingerprints ?? [],
              lastPolledAt: now,
              lastStatus: 304,
            },
            now,
          );
          yield* breaker.recordSuccess(0);
        }
        const flushed = !dryRun && coalescer ? yield* self.flushCoalesced(trigger) : [];
        const pending = coalescer ? yield* coalescer.pendingCount() : 0;
        return {
          ok: true,
          notModified: flushed.length === 0,
          circuitOpen: false,
          circuit: yield* breaker.snapshot(),
          stimuli: flushed,
          coalescedPending: pending,
          cursor: prev?.cursor ?? null,
          snapshotHash,
          tokensUsed: 0,
          ...(dryRun ? { dryRun: true } : {}),
        };
      }

      const seenSet = new Set(prev?.seenFingerprints ?? []);
      const nextSeen = [...(prev?.seenFingerprints ?? [])];
      let nextCursor = prev?.cursor ?? null;
      let nextLastItemId = prev?.lastItemId ?? null;
      const eventName =
        cfg.eventName?.trim() || `${serverRow.name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}.delta`;

      const freshStimuli: Stimulus[] = [];
      for (const entry of itemEntries) {
        if (seenSet.has(entry.fp)) continue;
        seenSet.add(entry.fp);
        nextSeen.push(entry.fp);
        if (entry.itemId) nextLastItemId = entry.itemId;
        if (entry.updatedAt && (!nextCursor || entry.updatedAt > nextCursor)) {
          nextCursor = entry.updatedAt;
        }
        freshStimuli.push({
          id: mintStimulusId("mcp"),
          triggerId: trigger.id,
          autonomicId: trigger.autonomicId,
          transport: "mcp_poll",
          eventName,
          ...(entry.itemId ? { itemId: entry.itemId } : {}),
          payload: scrubStimulusOutput({
            ...entry.item,
            ...(cfg.resourceId ? { _connectorResourceId: cfg.resourceId } : {}),
            ...(cfg.resourceLabel ? { _connectorResourceLabel: cfg.resourceLabel } : {}),
          }),
          receivedAt: now,
          tokensUsed: 0,
        });
      }

      let emittedStimuli: readonly Stimulus[] = freshStimuli;
      let coalescedPending = 0;

      if (!dryRun) {
        writeTriggerCursor(
          self.db,
          {
            triggerId: trigger.id,
            etag: snapshotHash,
            cursor: nextCursor,
            lastItemId: nextLastItemId,
            seenFingerprints: nextSeen,
            lastPolledAt: now,
            lastStatus: 200,
          },
          now,
        );
        yield* breaker.recordSuccess(0);

        if (coalescer && freshStimuli.length > 0) {
          for (const s of freshStimuli) {
            yield* coalescer.enqueue(s, trigger.id);
          }
          emittedStimuli = yield* self.flushCoalesced(trigger);
          coalescedPending = yield* coalescer.pendingCount();
        } else {
          for (const s of freshStimuli) {
            self.onStimulus?.(s);
          }
        }
      }

      return {
        ok: true,
        notModified: freshStimuli.length === 0 && emittedStimuli.length === 0,
        circuitOpen: false,
        circuit: yield* breaker.snapshot(),
        stimuli: emittedStimuli,
        coalescedPending,
        cursor: nextCursor,
        snapshotHash,
        tokensUsed: 0,
        ...(dryRun ? { dryRun: true } : {}),
      };
    });
  }
}
