/**
 * Reactive store and pure field-formatting helpers for Cortex interactive
 * `CortexOp` Offer Cards (`GET /api/ops/offers`, `POST /api/ops/offers/:offerId/accept|dismiss`,
 * and live WS `cortex.offer.proposed` / `cortex.offer.updated` frames).
 */
import { get, writable } from "svelte/store";
import { CORTEX_SERVER_URL } from "$lib/constants.js";

/** Live WebSocket message `type` emitted when an Offer Card is proposed. */
export const CORTEX_OFFER_PROPOSED_TYPE = "cortex.offer.proposed";

/** Live WebSocket message `type` emitted when an Offer Card transitions. */
export const CORTEX_OFFER_UPDATED_TYPE = "cortex.offer.updated";

/** Lifecycle status of an Offer Card. */
export type OpOfferStatus = "pending" | "accepted" | "dismissed";

/** Wire representation of a `CortexOpOffer` returned by Cortex server. */
export interface CortexOpOfferWire {
  readonly offerId: string;
  readonly opId: string;
  readonly kind: string;
  readonly title: string;
  readonly summary: string;
  readonly effect: "read" | "write" | "destructive";
  readonly input: Readonly<Record<string, unknown>>;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly createdAt: number;
  readonly status: OpOfferStatus;
  readonly result?: unknown;
  readonly error?: string;
}

/** State held by {@link createOpOffersStore}. */
export interface OpOffersState {
  readonly sessionId: string | null;
  readonly offers: readonly CortexOpOfferWire[];
  readonly busy: readonly string[];
  readonly settledIds: readonly string[];
}

/** LocalStorage key persisting accepted/dismissed offer IDs across page reloads. */
export const SETTLED_OFFERS_STORAGE_KEY = "cortex:op-offers:settled:v1";

const MAX_SETTLED_OFFERS = 200;

/** Minimal storage interface for persisting settled offer IDs (defaults to `localStorage`). */
export interface OfferStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Options for {@link createOpOffersStore}. */
export interface OpOffersStoreOptions {
  readonly storage?: OfferStorageLike | null;
}

/** Human-readable key/value row for previewing an Offer Card's validated input fields. */
export interface OfferPreviewField {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly mono: boolean;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** Format a camelCase or dot-separated field key into a readable sentence-case label. */
export function humanizeFieldKey(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .trim()
    .toLowerCase();
  return spaced.length === 0 ? key : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Format a single validated input value for preview display. */
export function formatOfferFieldValue(value: unknown): { readonly text: string; readonly mono: boolean } {
  if (typeof value === "boolean") return { text: value ? "Yes" : "No", mono: false };
  if (typeof value === "number") return { text: String(value), mono: true };
  if (typeof value === "string") {
    const trimmed = value.trim();
    const text = trimmed.length > 140 ? `${trimmed.slice(0, 137)}…` : trimmed;
    return { text, mono: /^[a-z0-9_./:-]+$/i.test(trimmed) && trimmed.length <= 64 };
  }
  if (Array.isArray(value)) {
    const joined = value.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(", ");
    return { text: joined.length > 140 ? `${joined.slice(0, 137)}…` : joined || "[]", mono: true };
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const preview = entries
      .slice(0, 4)
      .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(" · ");
    const suffix = entries.length > 4 ? ` (+${entries.length - 4} more)` : "";
    return { text: `${preview}${suffix}` || "(empty)", mono: true };
  }
  return { text: String(value ?? ""), mono: false };
}

/** Convert an offer's validated `input` record into clean preview rows for `OpOfferCard`. */
export function formatOfferFields(input: Readonly<Record<string, unknown>>): readonly OfferPreviewField[] {
  const rows: OfferPreviewField[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null || value === "") continue;
    const formatted = formatOfferFieldValue(value);
    rows.push({
      key,
      label: humanizeFieldKey(key),
      value: formatted.text,
      mono: formatted.mono,
    });
  }
  return rows;
}

/** Primary action button label for an Offer Card based on its `opId` verb. */
export function offerAcceptLabel(opId: string): string {
  const verb = opId.split(".")[1] ?? "";
  if (verb === "create" || verb === "spawn" || verb === "save") return "Create";
  if (verb === "start" || verb === "run") return "Run";
  return "Apply";
}

/** Crisp transient toast copy when an Offer Card succeeds. */
export function formatOfferCreatedToast(offer: CortexOpOfferWire): string {
  const input = offer.input;
  const label =
    (typeof input.name === "string" && input.name.trim()) ||
    (typeof input.id === "string" && input.id.trim()) ||
    (typeof input.botId === "string" && input.botId.trim()) ||
    offer.title ||
    offer.opId;
  const verb = offer.opId.split(".")[1] ?? "";
  if (verb === "save") return `Saved ${label}`;
  if (verb === "create" || verb === "spawn") return `Created ${label}`;
  if (verb === "start" || verb === "run") return `Started ${label}`;
  return `Applied ${label}`;
}

/** True when an Offer Card should still render inline in chat (pending and not settled). */
export function isOfferVisible(
  offer: CortexOpOfferWire,
  settledIds: readonly string[],
  sessionId?: string | null,
): boolean {
  if (offer.status !== "pending") return false;
  if (settledIds.includes(offer.offerId)) return false;
  if (sessionId && offer.sessionId !== undefined && offer.sessionId !== sessionId) return false;
  return true;
}

function defaultStorage(): OfferStorageLike | null {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    /* ignore restricted storage environments */
  }
  return null;
}

function readSettledIds(storage: OfferStorageLike | null): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(SETTLED_OFFERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim() !== "");
  } catch {
    return [];
  }
}

function writeSettledIds(storage: OfferStorageLike | null, ids: readonly string[]): void {
  if (!storage) return;
  try {
    const capped = ids.length > MAX_SETTLED_OFFERS ? ids.slice(ids.length - MAX_SETTLED_OFFERS) : ids;
    storage.setItem(SETTLED_OFFERS_STORAGE_KEY, JSON.stringify(capped));
  } catch {
    /* ignore quota/security errors */
  }
}

/** Parse a raw live WS frame as a `CortexOpOfferWire` if it is an offer event; returns `null` otherwise. */
export function parseOfferWsMessage(raw: unknown): CortexOpOfferWire | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== CORTEX_OFFER_PROPOSED_TYPE && msg.type !== CORTEX_OFFER_UPDATED_TYPE) return null;
  const payload = msg.payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const offer = (payload as Record<string, unknown>).offer;
  if (typeof offer !== "object" || offer === null || Array.isArray(offer)) return null;
  const o = offer as Record<string, unknown>;
  if (typeof o.offerId !== "string" || typeof o.opId !== "string" || typeof o.status !== "string") return null;
  const status: OpOfferStatus =
    o.status === "accepted" || o.status === "dismissed" ? o.status : "pending";
  const effect: CortexOpOfferWire["effect"] =
    o.effect === "read" || o.effect === "destructive" ? o.effect : "write";
  const input =
    typeof o.input === "object" && o.input !== null && !Array.isArray(o.input)
      ? (o.input as Record<string, unknown>)
      : {};
  return {
    offerId: o.offerId,
    opId: o.opId,
    kind: typeof o.kind === "string" ? o.kind : (o.opId.split(".")[0] ?? "cortex"),
    title: typeof o.title === "string" ? o.title : o.opId,
    summary: typeof o.summary === "string" ? o.summary : "",
    effect,
    input,
    ...(typeof o.sessionId === "string" ? { sessionId: o.sessionId } : {}),
    ...(typeof o.runId === "string" ? { runId: o.runId } : {}),
    createdAt: typeof o.createdAt === "number" ? o.createdAt : Date.now(),
    status,
    ...(o.result !== undefined ? { result: o.result } : {}),
    ...(typeof o.error === "string" ? { error: o.error } : {}),
  };
}

/** Create a reactive store managing Offer Cards for the active Chat session. */
export function createOpOffersStore(
  fetchFn: FetchFn = (url, init) => fetch(url, init),
  options: OpOffersStoreOptions = {},
) {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const initialSettled = readSettledIds(storage);
  const store = writable<OpOffersState>({
    sessionId: null,
    offers: [],
    busy: [],
    settledIds: initialSettled,
  });

  const setBusy = (offerId: string, on: boolean) =>
    store.update((s) => ({
      ...s,
      busy: on
        ? s.busy.includes(offerId)
          ? s.busy
          : [...s.busy, offerId]
        : s.busy.filter((id) => id !== offerId),
    }));

  const markSettled = (offerIds: readonly string[]): void => {
    if (offerIds.length === 0) return;
    store.update((s) => {
      const nextSettled = [...s.settledIds];
      let changed = false;
      for (const id of offerIds) {
        if (!nextSettled.includes(id)) {
          nextSettled.push(id);
          changed = true;
        }
      }
      const trimmed =
        nextSettled.length > MAX_SETTLED_OFFERS
          ? nextSettled.slice(nextSettled.length - MAX_SETTLED_OFFERS)
          : nextSettled;
      if (changed) writeSettledIds(storage, trimmed);
      const settledSet = new Set(trimmed);
      return {
        ...s,
        settledIds: trimmed,
        offers: s.offers.filter((item) => !settledSet.has(item.offerId) && item.status === "pending"),
      };
    });
  };

  function reset(sessionId: string | null): void {
    store.update((s) => ({ sessionId, offers: [], busy: [], settledIds: s.settledIds }));
  }

  function upsert(offer: CortexOpOfferWire): void {
    if (offer.status !== "pending") {
      markSettled([offer.offerId]);
      return;
    }
    store.update((s) => {
      if (s.settledIds.includes(offer.offerId)) return s;
      if (s.sessionId !== null && offer.sessionId !== undefined && offer.sessionId !== s.sessionId) {
        return s;
      }
      const idx = s.offers.findIndex((item) => item.offerId === offer.offerId);
      if (idx === -1) return { ...s, offers: [...s.offers, offer] };
      const next = [...s.offers];
      next[idx] = offer;
      return { ...s, offers: next };
    });
  }

  async function load(sessionId: string): Promise<readonly CortexOpOfferWire[]> {
    store.update((s) => ({ ...s, sessionId }));
    const url = `${CORTEX_SERVER_URL}/api/ops/offers?sessionId=${encodeURIComponent(sessionId)}`;
    const res = await fetchFn(url);
    if (!res.ok) return [];
    const data = (await res.json().catch(() => ({}))) as { offers?: CortexOpOfferWire[] };
    const list = Array.isArray(data.offers) ? data.offers : [];

    const newlySettled = list.filter((o) => o.status !== "pending").map((o) => o.offerId);
    if (newlySettled.length > 0) markSettled(newlySettled);

    let visible: readonly CortexOpOfferWire[] = [];
    store.update((s) => {
      if (s.sessionId !== sessionId) return s;
      const settledSet = new Set(s.settledIds);
      visible = list.filter((o) => o.status === "pending" && !settledSet.has(o.offerId));
      return { ...s, offers: visible };
    });
    return visible;
  }

  async function act(
    offerId: string,
    verb: "accept" | "dismiss",
    inputOverride?: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly ok: true; readonly offer: CortexOpOfferWire } | { readonly ok: false; readonly error: string }> {
    setBusy(offerId, true);
    try {
      const payload =
        verb === "accept" && inputOverride !== undefined ? { input: inputOverride } : {};
      const res = await fetchFn(
        `${CORTEX_SERVER_URL}/api/ops/offers/${encodeURIComponent(offerId)}/${verb}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
      );
      const body = (await res.json().catch(() => ({}))) as {
        offer?: CortexOpOfferWire;
        message?: string;
        error?: string;
      };
      if (res.ok && body.offer) {
        markSettled([offerId]);
        return { ok: true, offer: body.offer };
      }
      if (verb === "dismiss" && (res.status === 404 || res.status === 409)) {
        markSettled([offerId]);
        if (body.offer) return { ok: true, offer: body.offer };
      }
      const errMsg = body.message ?? body.error ?? `Request failed (${res.status})`;
      if (body.offer) {
        // Keep the card and always show a banner: the server omits `error` on 404/409 offers.
        upsert(body.offer.error === undefined ? { ...body.offer, error: errMsg } : body.offer);
      } else {
        store.update((s) => ({
          ...s,
          offers: s.offers.map((item) =>
            item.offerId === offerId ? { ...item, error: errMsg } : item,
          ),
        }));
      }
      return { ok: false, error: errMsg };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      store.update((s) => ({
        ...s,
        offers: s.offers.map((item) =>
          item.offerId === offerId ? { ...item, error: errMsg } : item,
        ),
      }));
      return { ok: false, error: errMsg };
    } finally {
      setBusy(offerId, false);
    }
  }

  return {
    subscribe: store.subscribe,
    snapshot: () => get(store),
    reset,
    upsert,
    load,
    accept: (offerId: string, inputOverride?: Readonly<Record<string, unknown>>) =>
      act(offerId, "accept", inputOverride),
    dismiss: (offerId: string) => act(offerId, "dismiss"),
  };
}

/** Shared singleton Offer Cards store for Cortex Chat UI. */
export const opOffersStore = createOpOffersStore();
