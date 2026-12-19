/**
 * Shared read-only Bot Inbox store & Chat Right Inspector toggle state.
 *
 * Reuses `GET /api/bot-inbox` via `fetchBotInbox` so `/inbox` and the
 * collapsible Right Inspector alongside `/chat` share one cache with zero
 * duplicate server endpoints.
 */
import { get, writable, type Readable } from "svelte/store";
import {
  fetchBotInbox,
  type BotInboxFilters,
  type BotInboxProjection,
} from "$lib/bot-inbox.js";

export const CHAT_INSPECTOR_OPEN_KEY = "cortex.chat.inspector.open";

export interface BotInboxStoreState {
  readonly projection: BotInboxProjection | null;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string;
  readonly filters: BotInboxFilters;
  readonly lastLoadedAt: number | null;
  readonly inspectorOpen: boolean;
}

export type BotInboxFetcher = (
  filters?: BotInboxFilters,
) => Promise<{ ok: true; data: BotInboxProjection } | { ok: false; error: string }>;

export interface BotInboxStore extends Readable<BotInboxStoreState> {
  load: (filters?: BotInboxFilters) => Promise<void>;
  refresh: () => Promise<void>;
  ensureLoaded: () => Promise<void>;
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
): BotInboxStore {
  const state = writable<BotInboxStoreState>({
    projection: null,
    loading: false,
    loaded: false,
    error: "",
    filters: {},
    lastLoadedAt: null,
    inspectorOpen: initialInspectorOpen,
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
    setInspectorOpen,
    toggleInspector,
  };
}

/** Shared singleton store for `/inbox` and the Chat Right Inspector. */
export const botInboxStore: BotInboxStore = createBotInboxStore(
  (filters) => fetchBotInbox(filters),
  readStoredInspectorOpen(),
);
