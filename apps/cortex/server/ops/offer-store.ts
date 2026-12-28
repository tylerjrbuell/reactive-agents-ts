/**
 * Session-scoped and desk-wide store for interactive `CortexOp` Offer Cards.
 *
 * Offering an op validates its input against the op's Effect Schema without mutating
 * state, records a pending {@link CortexOpOffer}, and broadcasts `cortex.offer.proposed`
 * over Cortex's live WebSocket bridge. Only an operator action (`accept` / `dismiss`)
 * executes the validated op or settles the card, broadcasting `cortex.offer.updated`.
 */
import { randomBytes } from "node:crypto";
import type { Context } from "effect";
import { Effect, Either, ParseResult, Schema } from "effect";
import type { CortexEventBridge } from "../services/event-bridge.js";
import { CORTEX_DESK_LIVE_AGENT_ID, type CortexLiveMessage } from "../types.js";
import { getCortexOp } from "./registry.js";
import type { AnyCortexOp, CortexOpDeps, CortexOpEffect, CortexOpError } from "./types.js";

/** Live WebSocket message `type` emitted when a new Offer Card is proposed. */
export const CORTEX_OFFER_PROPOSED_TYPE = "cortex.offer.proposed";

/** Live WebSocket message `type` emitted when an Offer Card transitions (accepted, dismissed, or failed). */
export const CORTEX_OFFER_UPDATED_TYPE = "cortex.offer.updated";

/** Lifecycle status of a {@link CortexOpOffer}. */
export type CortexOpOfferStatus = "pending" | "accepted" | "dismissed";

/** Typed interactive Offer Card persisted/broadcast for Cortex UI confirmation. */
export interface CortexOpOffer {
  readonly offerId: string;
  readonly opId: string;
  readonly kind: string;
  readonly title: string;
  readonly summary: string;
  readonly effect: CortexOpEffect;
  readonly input: Readonly<Record<string, unknown>>;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly createdAt: number;
  readonly status: CortexOpOfferStatus;
  readonly result?: unknown;
  readonly error?: string;
}

/** Event emitted whenever an offer is proposed or updated. */
export interface CortexOfferEvent {
  readonly type: typeof CORTEX_OFFER_PROPOSED_TYPE | typeof CORTEX_OFFER_UPDATED_TYPE;
  readonly offer: CortexOpOffer;
}

/** Callback notified when an offer is proposed or updated. */
export type OfferEventEmitter = (event: CortexOfferEvent) => void;

/** Result of accepting an offer. */
export type AcceptOfferResult =
  | { readonly ok: true; readonly offer: CortexOpOffer; readonly result: unknown }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      readonly offer?: CortexOpOffer;
    };

/** Result of dismissing an offer. */
export type DismissOfferResult =
  | { readonly ok: true; readonly offer: CortexOpOffer }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      readonly offer?: CortexOpOffer;
    };

/** Store managing pending and settled {@link CortexOpOffer} records. */
export interface CortexOpOfferStore {
  /** Create a pending Offer Card from an already schema-validated op input and broadcast it. */
  readonly propose: (params: {
    readonly op: AnyCortexOp;
    readonly input: Readonly<Record<string, unknown>>;
    readonly sessionId?: string;
    readonly runId?: string;
  }) => CortexOpOffer;
  /** List offers, optionally filtered by chat `sessionId` (includes unscoped CLI offers) and/or `status`. */
  readonly list: (filter?: {
    readonly sessionId?: string;
    readonly status?: CortexOpOfferStatus;
  }) => readonly CortexOpOffer[];
  /** Look up one offer by ID. */
  readonly get: (offerId: string) => CortexOpOffer | undefined;
  /** Execute a pending offer's validated op on behalf of the operator, optionally overriding `input`. */
  readonly accept: (
    offerId: string,
    deps: CortexOpDeps,
    inputOverride?: Readonly<Record<string, unknown>>,
  ) => Promise<AcceptOfferResult>;
  /** Dismiss a pending offer without executing it. */
  readonly dismiss: (offerId: string) => DismissOfferResult;
}

/** Options for {@link createCortexOpOfferStore}. */
export interface CortexOpOfferStoreOptions {
  readonly onEvent?: OfferEventEmitter;
  readonly now?: () => number;
  readonly maxOffers?: number;
}

const DEFAULT_MAX_OFFERS = 200;

function humanizeOpId(opId: string): string {
  const [noun = "cortex", verb = "action"] = opId.split(".");
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replace(/([a-z])([A-Z])/g, "$1 $2");
  return `${cap(verb)} ${cap(noun)}`;
}

function humanizePreferenceKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .trim()
    .toLowerCase();
}

function buildOfferSummary(op: AnyCortexOp, input: Readonly<Record<string, unknown>>): string {
  if (op.id === "settings.update") {
    const patch = isPlainRecord(input.patch) ? input.patch : undefined;
    const keys = patch
      ? Object.entries(patch)
          .filter(([, value]) => value !== undefined)
          .map(([key]) => humanizePreferenceKey(key))
      : [];
    if (keys.length === 1) return `Update Cortex preference: ${keys[0]}`;
    if (keys.length > 1 && keys.length <= 3) return `Update Cortex preferences: ${keys.join(", ")}`;
    if (keys.length > 3) return `Update ${keys.length} Cortex preferences`;
    return "Update Cortex preferences";
  }
  const label =
    (typeof input.name === "string" && input.name.trim()) ||
    (typeof input.id === "string" && input.id.trim()) ||
    (typeof input.botId === "string" && input.botId.trim()) ||
    (typeof input.triggerId === "string" && input.triggerId.trim()) ||
    (typeof input.prompt === "string" && input.prompt.trim().slice(0, 80)) ||
    undefined;
  const base = op.summary.replace(/[{}]/g, "").trim();
  return label ? `${base} (${label})` : base;
}

/** Build a typed {@link CortexOpOffer} record without mutating state. */
export function buildOfferRecord(params: {
  readonly op: AnyCortexOp;
  readonly input: Readonly<Record<string, unknown>>;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly now?: () => number;
}): CortexOpOffer {
  const kind = params.op.id.split(".")[0] ?? "cortex";
  const offerId = `offer_${randomBytes(8).toString("hex")}`;
  return {
    offerId,
    opId: params.op.id,
    kind,
    title: params.op.mcpTitle ?? humanizeOpId(params.op.id),
    summary: buildOfferSummary(params.op, params.input),
    effect: params.op.effect,
    input: { ...params.input },
    ...(params.sessionId !== undefined && params.sessionId.trim() !== ""
      ? { sessionId: params.sessionId.trim() }
      : {}),
    ...(params.runId !== undefined && params.runId.trim() !== ""
      ? { runId: params.runId.trim() }
      : {}),
    createdAt: (params.now ?? Date.now)(),
    status: "pending",
  };
}

const errorHttpStatus = (err: CortexOpError): number =>
  err.protocolInvalidParams === true || err.code === "invalid-params"
    ? 400
    : err.code === "not-found"
      ? 404
      : 422;

function formatDecodeError(err: ParseResult.ParseError): string {
  const issue = ParseResult.ArrayFormatter.formatErrorSync(err)[0];
  if (!issue) return "invalid input";
  const path = issue.path.map(String).join(".");
  return path === "" ? issue.message : `${path}: ${issue.message}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Create an in-memory {@link CortexOpOfferStore} with optional live WebSocket event broadcasting. */
export function createCortexOpOfferStore(options: CortexOpOfferStoreOptions = {}): CortexOpOfferStore {
  const now = options.now ?? Date.now;
  const maxOffers = Math.max(10, options.maxOffers ?? DEFAULT_MAX_OFFERS);
  const offers = new Map<string, CortexOpOffer>();
  const inFlight = new Set<string>();

  const emit = (type: CortexOfferEvent["type"], offer: CortexOpOffer): void => {
    if (!options.onEvent) return;
    try {
      options.onEvent({ type, offer });
    } catch {
      /* WS fan-out must never fail offer creation or settlement */
    }
  };

  const prune = (): void => {
    if (offers.size <= maxOffers) return;
    for (const [id, offer] of offers) {
      if (offers.size <= maxOffers) break;
      if (offer.status !== "pending") offers.delete(id);
    }
    while (offers.size > maxOffers) {
      const oldest = offers.keys().next().value;
      if (oldest === undefined) break;
      offers.delete(oldest);
    }
  };

  return {
    propose(params) {
      const offer = buildOfferRecord({ ...params, now });
      offers.set(offer.offerId, offer);
      prune();
      emit(CORTEX_OFFER_PROPOSED_TYPE, offer);
      return offer;
    },

    list(filter) {
      const result: CortexOpOffer[] = [];
      for (const offer of offers.values()) {
        if (filter?.status !== undefined && offer.status !== filter.status) continue;
        if (
          filter?.sessionId !== undefined &&
          offer.sessionId !== undefined &&
          offer.sessionId !== filter.sessionId
        ) {
          continue;
        }
        result.push(offer);
      }
      return result;
    },

    get(offerId) {
      return offers.get(offerId);
    },

    async accept(offerId, deps, inputOverride) {
      const existing = offers.get(offerId);
      if (!existing) {
        return { ok: false, status: 404, code: "not-found", message: `Offer "${offerId}" not found.` };
      }
      if (existing.status !== "pending" || inFlight.has(offerId)) {
        return {
          ok: false,
          status: 409,
          code: "conflict",
          message: `Offer "${offerId}" is already ${inFlight.has(offerId) ? "being executed" : existing.status}.`,
          offer: existing,
        };
      }
      const op = getCortexOp(existing.opId);
      if (!op) {
        return {
          ok: false,
          status: 404,
          code: "not-found",
          message: `Unknown op "${existing.opId}".`,
          offer: existing,
        };
      }

      const candidateInput = inputOverride !== undefined ? inputOverride : existing.input;
      const decoded = Schema.decodeUnknownEither(op.input)(candidateInput);
      if (Either.isLeft(decoded)) {
        const message = formatDecodeError(decoded.left);
        const updated: CortexOpOffer = { ...existing, error: message };
        offers.set(offerId, updated);
        emit(CORTEX_OFFER_UPDATED_TYPE, updated);
        return { ok: false, status: 400, code: "invalid_input", message, offer: updated };
      }
      const validationError = op.validate?.(decoded.right);
      if (validationError) {
        const updated: CortexOpOffer = { ...existing, error: validationError };
        offers.set(offerId, updated);
        emit(CORTEX_OFFER_UPDATED_TYPE, updated);
        return { ok: false, status: 400, code: "invalid_input", message: validationError, offer: updated };
      }

      const validatedInput = isPlainRecord(decoded.right) ? decoded.right : candidateInput;
      const withInput: CortexOpOffer =
        inputOverride !== undefined
          ? {
              ...existing,
              input: { ...validatedInput },
              summary: buildOfferSummary(op, validatedInput),
            }
          : existing;

      inFlight.add(offerId);
      try {
        const outcome = await Effect.runPromise(Effect.either(op.run(deps, decoded.right)));
        if (Either.isRight(outcome)) {
          const { error: _clearedError, ...base } = withInput;
          const accepted: CortexOpOffer = {
            ...base,
            status: "accepted",
            result: outcome.right ?? null,
          };
          offers.set(offerId, accepted);
          emit(CORTEX_OFFER_UPDATED_TYPE, accepted);
          return { ok: true, offer: accepted, result: outcome.right ?? null };
        }
        const err = outcome.left;
        const failed: CortexOpOffer = { ...withInput, error: err.message };
        offers.set(offerId, failed);
        emit(CORTEX_OFFER_UPDATED_TYPE, failed);
        return {
          ok: false,
          status: errorHttpStatus(err),
          code: err.code,
          message: err.message,
          offer: failed,
        };
      } finally {
        inFlight.delete(offerId);
      }
    },

    dismiss(offerId) {
      const existing = offers.get(offerId);
      if (!existing) {
        return { ok: false, status: 404, code: "not-found", message: `Offer "${offerId}" not found.` };
      }
      if (existing.status !== "pending") {
        return {
          ok: false,
          status: 409,
          code: "conflict",
          message: `Offer "${offerId}" is already ${existing.status}.`,
          offer: existing,
        };
      }
      const { error: _clearedError, ...base } = existing;
      const dismissed: CortexOpOffer = { ...base, status: "dismissed" };
      offers.set(offerId, dismissed);
      emit(CORTEX_OFFER_UPDATED_TYPE, dismissed);
      return { ok: true, offer: dismissed };
    },
  };
}

/** Build an {@link OfferEventEmitter} backed by `CortexEventBridge` on the desk broadcast channel. */
export function createBridgeOfferBroadcaster(
  bridge: Context.Tag.Service<CortexEventBridge>,
): OfferEventEmitter {
  return ({ type, offer }) => {
    const msg: CortexLiveMessage = {
      v: 1,
      ts: Date.now(),
      agentId: CORTEX_DESK_LIVE_AGENT_ID,
      runId: offer.runId ?? "op-offer",
      source: "eventbus",
      type,
      ...(offer.sessionId ? { sessionId: offer.sessionId } : {}),
      payload: { offer },
    };
    Effect.runFork(bridge.broadcast(CORTEX_DESK_LIVE_AGENT_ID, msg));
  };
}
