/**
 * Shared Bot Inbox store & Chat Right Inspector toggle state.
 *
 * Reuses `GET /api/bot-inbox` via `fetchBotInbox` and the single narrow
 * `POST /api/bot-inbox/gates/:gateId/answer` write endpoint so `/inbox` and
 * the collapsible Right Inspector share one cache with zero duplicate state.
 */
import { get, writable, type Readable } from "svelte/store";
import {
  answerDecisionGate,
  fetchBotInbox,
  type AnswerGateInput,
  type AnswerGateResult,
  type BotInboxFilters,
  type BotInboxProjection,
} from "$lib/bot-inbox.js";

export const CHAT_INSPECTOR_OPEN_KEY = "cortex.chat.inspector.open";

export interface GateActionError {
  readonly message: string;
  readonly conflict: boolean;
}

export interface BotInboxStoreState {
  readonly projection: BotInboxProjection | null;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string;
  readonly filters: BotInboxFilters;
  readonly lastLoadedAt: number | null;
  readonly inspectorOpen: boolean;
  readonly gateBusyById: Readonly<Record<string, boolean>>;
  readonly gateErrorById: Readonly<Record<string, GateActionError>>;
}

export type BotInboxFetcher = (
  filters?: BotInboxFilters,
) => Promise<{ ok: true; data: BotInboxProjection } | { ok: false; error: string }>;

export type BotInboxGateAnswerer = (
  gateId: string,
  input: AnswerGateInput,
) => Promise<AnswerGateResult>;

export interface BotInboxStore extends Readable<BotInboxStoreState> {
  load: (filters?: BotInboxFilters) => Promise<void>;
  refresh: () => Promise<void>;
  ensureLoaded: () => Promise<void>;
  answerGate: (gateId: string, input: AnswerGateInput) => Promise<AnswerGateResult>;
  clearGateError: (gateId: string) => void;
  setInspectorOpen: (open: boolean) => void;
  toggleInspector: () => void;
}

function readStoredInspectorOpen(): boolean {
  try {
    if (typeof window === "undefined") return false;
    const raw = window.localStorage.getItem(CHAT_INSPECTOR_OPEN_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return window.matchMedia("(min-width: 1280px)").matches;
  } catch {
    return false;
  }
}

function writeStoredInspectorOpen(open: boolean): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(CHAT_INSPECTOR_OPEN_KEY, open ? "1" : "0");
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

/**
 * Create an isolated Bot Inbox store (used as a singleton in the app and
 * instantiated per test in unit tests).
 */
export function createBotInboxStore(
  fetcher: BotInboxFetcher = (filters) => fetchBotInbox(filters),
  initialInspectorOpen = false,
  gateAnswerer: BotInboxGateAnswerer = (gateId, input) => answerDecisionGate(gateId, input),
): BotInboxStore {
  const state = writable<BotInboxStoreState>({
    projection: null,
    loading: false,
    loaded: false,
    error: "",
    filters: {},
    lastLoadedAt: null,
    inspectorOpen: initialInspectorOpen,
    gateBusyById: {},
    gateErrorById: {},
  });

  let requestSeq = 0;

  async function load(filters: BotInboxFilters = {}): Promise<void> {
    const seq = ++requestSeq;
    const normalized: BotInboxFilters = {
      ...(filters.agentId ? { agentId: filters.agentId } : {}),
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.gateStatus ? { gateStatus: filters.gateStatus } : {}),
      ...(filters.outcome ? { outcome: filters.outcome } : {}),
      ...(filters.limit !== undefined ? { limit: filters.limit } : {}),
    };
    state.update((s) => ({ ...s, loading: true, error: "", filters: normalized }));
    const res = await fetcher(normalized);
    if (seq !== requestSeq) return;
    if (res.ok) {
      state.update((s) => ({
        ...s,
        projection: res.data,
        loading: false,
        loaded: true,
        error: "",
        lastLoadedAt: Date.now(),
      }));
    } else {
      state.update((s) => ({
        ...s,
        loading: false,
        loaded: true,
        error: res.error,
      }));
    }
  }

  async function refresh(): Promise<void> {
    await load(get(state).filters);
  }

  async function ensureLoaded(): Promise<void> {
    const current = get(state);
    if (current.loaded || current.loading) return;
    await load({});
  }

  function clearGateError(gateId: string): void {
    state.update((s) => {
      if (!(gateId in s.gateErrorById)) return s;
      const next = { ...s.gateErrorById };
      delete next[gateId];
      return { ...s, gateErrorById: next };
    });
  }

  async function answerGate(gateId: string, input: AnswerGateInput): Promise<AnswerGateResult> {
    state.update((s) => {
      const nextErrors = { ...s.gateErrorById };
      delete nextErrors[gateId];
      return {
        ...s,
        gateBusyById: { ...s.gateBusyById, [gateId]: true },
        gateErrorById: nextErrors,
      };
    });

    const res = await gateAnswerer(gateId, input);

    if (res.ok) {
      state.update((s) => {
        const nextBusy = { ...s.gateBusyById };
        delete nextBusy[gateId];
        return { ...s, gateBusyById: nextBusy };
      });
      await refresh();
      return res;
    }

    const message = res.conflict
      ? res.error || "This gate changed in another view. Refresh to load the latest state."
      : res.error;

    state.update((s) => {
      const nextBusy = { ...s.gateBusyById };
      delete nextBusy[gateId];
      return {
        ...s,
        gateBusyById: nextBusy,
        gateErrorById: {
          ...s.gateErrorById,
          [gateId]: { message, conflict: res.conflict },
        },
      };
    });
    return res;
  }

  function setInspectorOpen(open: boolean): void {
    state.update((s) => ({ ...s, inspectorOpen: open }));
    writeStoredInspectorOpen(open);
    if (open) {
      void ensureLoaded();
    }
  }

  function toggleInspector(): void {
    setInspectorOpen(!get(state).inspectorOpen);
  }

  return {
    subscribe: state.subscribe,
    load,
    refresh,
    ensureLoaded,
    answerGate,
    clearGateError,
    setInspectorOpen,
    toggleInspector,
  };
}

/** Shared singleton store for `/inbox` and the Chat Right Inspector. */
export const botInboxStore: BotInboxStore = createBotInboxStore(
  (filters) => fetchBotInbox(filters),
  readStoredInspectorOpen(),
);
