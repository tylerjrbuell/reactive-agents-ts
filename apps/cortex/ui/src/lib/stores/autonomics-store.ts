/**
 * Shared client store for `/autonomics` and `AutonomicsSidebarList.svelte`.
 *
 * Keeps the sidebar and main page in immediate sync on create, update, pause,
 * enable, delete, and manual run actions.
 */
import { get, writable, type Readable } from "svelte/store";
import {
  createAutonomicApi,
  deleteAutonomicApi,
  fetchAutonomics,
  runAutonomicApi,
  updateAutonomicApi,
  type AutonomicApiResult,
  type AutonomicEntry,
  type AutonomicMutationPayload,
} from "$lib/autonomics.js";

export interface AutonomicsStoreState {
  readonly items: readonly AutonomicEntry[];
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string;
  readonly busyById: Readonly<Record<string, boolean>>;
  readonly createModalOpen: boolean;
  readonly editingItem: AutonomicEntry | null;
}

export interface AutonomicsStore extends Readable<AutonomicsStoreState> {
  load: () => Promise<void>;
  refresh: () => Promise<void>;
  ensureLoaded: () => Promise<void>;
  openCreate: () => void;
  openEdit: (entry: AutonomicEntry) => void;
  closeModal: () => void;
  create: (payload: AutonomicMutationPayload) => Promise<AutonomicApiResult<{ autonomic: AutonomicEntry }>>;
  update: (id: string, payload: AutonomicMutationPayload) => Promise<AutonomicApiResult<{ autonomic: AutonomicEntry }>>;
  remove: (id: string) => Promise<AutonomicApiResult<{ deleted: boolean; id: string }>>;
  runNow: (id: string) => Promise<AutonomicApiResult<{ triggered: boolean; runId: string; agentId: string }>>;
}

export function createAutonomicsStore(): AutonomicsStore {
  const state = writable<AutonomicsStoreState>({
    items: [],
    loading: false,
    loaded: false,
    error: "",
    busyById: {},
    createModalOpen: false,
    editingItem: null,
  });

  let seq = 0;

  async function load(): Promise<void> {
    const currentSeq = ++seq;
    state.update((s) => ({ ...s, loading: true, error: "" }));
    const res = await fetchAutonomics();
    if (currentSeq !== seq) return;
    if (res.ok) {
      state.update((s) => ({
        ...s,
        items: res.data.autonomics,
        loading: false,
        loaded: true,
        error: "",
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

  async function ensureLoaded(): Promise<void> {
    const cur = get(state);
    if (cur.loaded || cur.loading) return;
    await load();
  }

  function setBusy(id: string, busy: boolean): void {
    state.update((s) => {
      const next = { ...s.busyById };
      if (busy) next[id] = true;
      else delete next[id];
      return { ...s, busyById: next };
    });
  }

  async function create(payload: AutonomicMutationPayload) {
    const res = await createAutonomicApi(payload);
    if (res.ok) {
      state.update((s) => ({
        ...s,
        items: [res.data.autonomic, ...s.items.filter((i) => i.id !== res.data.autonomic.id)],
        createModalOpen: false,
        editingItem: null,
        error: "",
      }));
    }
    return res;
  }

  async function update(id: string, payload: AutonomicMutationPayload) {
    setBusy(id, true);
    const res = await updateAutonomicApi(id, payload);
    setBusy(id, false);
    if (res.ok) {
      state.update((s) => ({
        ...s,
        items: s.items.map((i) => (i.id === id ? res.data.autonomic : i)),
        createModalOpen: false,
        editingItem: null,
        error: "",
      }));
    }
    return res;
  }

  async function remove(id: string) {
    setBusy(id, true);
    const res = await deleteAutonomicApi(id);
    setBusy(id, false);
    if (res.ok) {
      state.update((s) => ({
        ...s,
        items: s.items.filter((i) => i.id !== id),
        error: "",
      }));
    }
    return res;
  }

  async function runNow(id: string) {
    setBusy(id, true);
    const res = await runAutonomicApi(id);
    setBusy(id, false);
    if (res.ok) {
      await load();
    }
    return res;
  }

  return {
    subscribe: state.subscribe,
    load,
    refresh: load,
    ensureLoaded,
    openCreate: () => state.update((s) => ({ ...s, createModalOpen: true, editingItem: null })),
    openEdit: (entry) => state.update((s) => ({ ...s, createModalOpen: true, editingItem: entry })),
    closeModal: () => state.update((s) => ({ ...s, createModalOpen: false, editingItem: null })),
    create,
    update,
    remove,
    runNow,
  };
}

/** Shared singleton store for `/autonomics` and `AutonomicsSidebarList.svelte`. */
export const autonomicsStore = createAutonomicsStore();
