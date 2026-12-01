/**
 * The hub's recent-activity feed and per-route counters, folded from the router's typed events.
 *
 * The router publishes `ChannelRouteMatched`, `ChannelRouteDenied`, `ChannelUnrouted`,
 * `ChannelTurnStarted/Completed/Dropped` and `ChannelOwnershipChanged`. None carries message text or
 * a secret, and neither does this feed: it keeps classifications, route ids and counts. The one text it
 * may show is the short ack line that went out (the event's `text` if the framework adds one, else the
 * route's own canned text). Pure, with an
 * injected clock, so a scripted event list pins it.
 */
import type { AgentEvent } from "@reactive-agents/core";
import { failureReasonText } from "./channel-hub-failure.js";

/** One line of the feed, newest first in a snapshot. */
export interface HubActivity {
  readonly at: number;
  readonly kind: "matched" | "denied" | "unrouted" | "answered" | "acknowledged" | "failed" | "dropped" | "conflict" | "edited" | "reset";
  readonly channelId?: string;
  readonly routeId?: string;
  /** Plain-words detail: the role, the drop reason, the failure reason. */
  readonly detail: string;
  /** On `acknowledged`: why canned text was sent although the route asked for a model-written ack. */
  readonly ackFallbackReason?: "timeout" | "empty" | "thinking_only" | "error";
  /** On `acknowledged`: milliseconds the model ack took (or waited before falling back). */
  readonly ackLatencyMs?: number;
  /** True for a simulated message (nothing was sent to the platform). */
  readonly simulated: boolean;
}

/** Counters for one route since the hub started. */
export interface RouteCounters {
  readonly matched: number;
  readonly denied: number;
  readonly answered: number;
  readonly failed: number;
  readonly dropped: number;
  readonly costUsd: number;
}

/** Where the feed and counters survive a restart (`db/hub-activity-queries.ts`). Optional: without it they live in memory. */
export interface HubActivityStore {
  readonly append: (a: HubActivity) => void;
  readonly bump: (routeId: string, delta: RouteCounters) => void;
  /** Oldest first, at most `limit` lines. */
  readonly loadFeed: (limit: number) => readonly HubActivity[];
  readonly loadCounters: () => ReadonlyMap<string, RouteCounters>;
}

const LIMIT = 50;
const zero: RouteCounters = { matched: 0, denied: 0, answered: 0, failed: 0, dropped: 0, costUsd: 0 };

/** Longest ack text kept in a feed line. */
const ACK_TEXT_MAX = 80;
/** The framework's canned defaults: the narration source falls back to "Still working on it…", the others to "On it...". */
const CANNED_DEFAULT = { narration: "Still working on it…", other: "On it..." } as const;

const clip = (t: string): string => {
  const one = t.replace(/\s+/g, " ").trim();
  return one.length > ACK_TEXT_MAX ? `${one.slice(0, ACK_TEXT_MAX - 1).trimEnd()}…` : one;
};

/**
 * The text an ack sent, when known: the event's own `text` if the framework carries one, else the
 * route's canned text for a canned send (a single string, or the framework default; a rotating list is unknown).
 */
const ackTextOf = (event: object, source: string, savedAck: unknown): string | undefined => {
  if ("text" in event && typeof event.text === "string" && event.text.trim() !== "") return clip(event.text);
  if (source !== "canned" || savedAck === undefined || savedAck === null || savedAck === false || typeof savedAck !== "object") return undefined;
  const custom = "text" in savedAck ? savedAck.text : undefined;
  if (typeof custom === "string" && custom.trim() !== "") return clip(custom);
  if (Array.isArray(custom) && custom.length > 0) return undefined;
  const routeSource = "source" in savedAck ? savedAck.source : undefined;
  return routeSource === "canned" || routeSource === "model" ? CANNED_DEFAULT.other : CANNED_DEFAULT.narration;
};

/** Plain-words ack line: source, role, latency (seconds, 1 decimal), why a model ack fell back, then the text sent when known. */
const ackDetail = (
  event: {
    readonly source?: string | undefined;
    readonly role: string;
    readonly ackFallbackReason?: string | undefined;
    readonly ackLatencyMs?: number | undefined;
  },
  text?: string,
): string => {
  const parts: string[] = [event.source ?? "canned", event.role];
  const head = parts.join(", ");
  const latency = event.ackLatencyMs !== undefined ? `${(event.ackLatencyMs / 1000).toFixed(1)}s` : undefined;
  const tail = event.ackFallbackReason
    ? `model ack fell back: ${event.ackFallbackReason}${latency ? ` after ${latency}` : ""}`
    : latency;
  return `acknowledged (${head}${tail ? `; ${tail}` : ""})${text ? `: "${text}"` : ""}`;
};

/** Folds router events; one instance per hub run. */
export class HubActivityTracker {
  private feed: HubActivity[] = [];
  private readonly counters = new Map<string, RouteCounters>();
  private readonly causes = new Map<string, string>();

  /** `turnTimeoutMsOf` names a route's turn limit so a timeout line can say how long it was. */
  constructor(
    private readonly now: () => number = Date.now,
    private readonly turnTimeoutMsOf: (routeId: string) => number | undefined = () => undefined,
    private readonly store?: HubActivityStore,
    /** A route's saved `ack` as stored, so a canned send can show the text that went out. */
    private readonly savedAckOf: (routeId: string) => unknown = () => undefined,
  ) {
    // Seed from what an earlier run recorded; live events add to it.
    if (store) {
      this.feed = [...store.loadFeed(LIMIT)];
      for (const [routeId, c] of store.loadCounters()) this.counters.set(routeId, c);
    }
  }

  private note(a: Omit<HubActivity, "at" | "simulated"> & { readonly simulated?: boolean | undefined }): void {
    const line: HubActivity = { ...a, at: this.now(), simulated: a.simulated === true };
    this.feed.push(line);
    this.store?.append(line);
    if (this.feed.length > LIMIT) this.feed.splice(0, this.feed.length - LIMIT);
  }

  private bump(routeId: string, add: Partial<RouteCounters>): void {
    const cur = this.counters.get(routeId) ?? zero;
    this.store?.bump(routeId, { ...zero, ...add });
    this.counters.set(routeId, {
      matched: cur.matched + (add.matched ?? 0),
      denied: cur.denied + (add.denied ?? 0),
      answered: cur.answered + (add.answered ?? 0),
      failed: cur.failed + (add.failed ?? 0),
      dropped: cur.dropped + (add.dropped ?? 0),
      costUsd: cur.costUsd + (add.costUsd ?? 0),
    });
  }

  /** Record a route edit made through the API (not a router event). */
  noteEdit(routeId: string, detail: string): void {
    this.note({ kind: "edited", routeId, detail });
  }

  /**
   * The sanitized cause of the turn that is failing on `routeId`. The resolver reports it before the router
   * emits `ChannelTurnCompleted`, which then carries it into the feed line (the event itself has only a reason).
   */
  noteCause(routeId: string, detail: string): void {
    this.causes.set(routeId, detail);
  }

  /** Fold one router event; every other event is ignored. */
  observe(event: AgentEvent): void {
    switch (event._tag) {
      case "ChannelRouteMatched":
        this.bump(event.routeId, { matched: 1 });
        this.note({ kind: "matched", channelId: event.channelId, routeId: event.routeId, detail: `sender is ${event.role}`, simulated: event.simulated });
        return;
      case "ChannelRouteDenied":
        this.bump(event.routeId, { denied: 1 });
        this.note({ kind: "denied", channelId: event.channelId, routeId: event.routeId, detail: "sender refused by the route", simulated: event.simulated });
        return;
      case "ChannelUnrouted":
        this.note({ kind: "unrouted", channelId: event.channelId, detail: "no enabled route matches", simulated: event.simulated });
        return;
      case "ChannelTurnCompleted":
        this.bump(event.routeId, event.ok ? { answered: 1, costUsd: event.costUsd ?? 0 } : { failed: 1 });
        const cause = this.causes.get(event.routeId);
        this.causes.delete(event.routeId);
        this.note({
          kind: event.ok ? "answered" : "failed",
          routeId: event.routeId,
          detail: event.ok ? `turn completed (${event.role})` : `${failureReasonText(event.reason, this.turnTimeoutMsOf(event.routeId))}${cause ? `: ${cause}` : ""}`,
          simulated: event.simulated,
        });
        return;
      case "ChannelTurnAcknowledged":
        this.note({
          kind: "acknowledged",
          routeId: event.routeId,
          detail: ackDetail(event, ackTextOf(event, event.source ?? "canned", this.savedAckOf(event.routeId))),
          ...(event.ackFallbackReason ? { ackFallbackReason: event.ackFallbackReason } : {}),
          ...(event.ackLatencyMs !== undefined ? { ackLatencyMs: event.ackLatencyMs } : {}),
          simulated: event.simulated,
        });
        return;
      case "ChannelTurnDropped":
        this.bump(event.routeId, { dropped: 1 });
        this.note({ kind: "dropped", routeId: event.routeId, detail: event.reason, simulated: event.simulated });
        return;
      case "ChannelConversationReset":
        // Classification only: the command text never reaches the event, and neither does any history.
        this.note({
          kind: "reset",
          routeId: event.routeId,
          detail: event.ok ? `conversation reset (${event.role})` : `conversation reset failed (${event.role})${event.reason ? `: ${event.reason}` : ""}`,
          simulated: event.simulated,
        });
        return;
      case "ChannelOwnershipChanged":
        this.note({ kind: "conflict", channelId: event.channelId, detail: "another consumer owns this account; the channel was stopped" });
        return;
      default:
        return;
    }
  }

  /** Counters for one route (zeros before any traffic). */
  countersOf(routeId: string): RouteCounters {
    return this.counters.get(routeId) ?? zero;
  }

  /** Newest first. */
  snapshot(): readonly HubActivity[] {
    return [...this.feed].reverse();
  }
}
