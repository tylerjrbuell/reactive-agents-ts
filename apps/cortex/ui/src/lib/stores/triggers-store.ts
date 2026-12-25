/**
 * Shared Svelte store for Cortex Triggers & Event Rules Engine.
 * Syncs with `/api/triggers` and `/api/triggers/firings` and controls
 * the `TriggerBuilder` drawer state.
 */
import { writable, type Readable } from "svelte/store";
import {
  DEFAULT_EVENT_CATALOG,
  DEFAULT_TRIGGER_PRESETS,
  createTriggerApi,
  deleteTriggerApi,
  fetchTriggerFiringsApi,
  fetchTriggersApi,
  pollTriggerApi,
  rotateWebhookSecretApi,
  runTriggerApi,
  simulateTriggerApi,
  toggleTriggerApi,
  updateTriggerApi,
  type EventCatalogItem,
  type PollTriggerResult,
  type RunTriggerResult,
  type SimulateTriggerResult,
  type TriggerApiResult,
  type TriggerFiringRecord,
  type TriggerMutationData,
  type TriggerPresetDefinition,
  type TriggerRecord,
  type TriggerUpsertPayload,
} from "$lib/triggers.js";
import { testFireTriggerApi } from "$lib/connector-triggers.js";
import {
  buildWebhookSecretReveal,
  cloneConfigWithoutGeneratedSecret,
  type WebhookSecretReveal,
} from "$lib/webhook-signing.js";

export interface TriggersStoreState {
  readonly items: readonly TriggerRecord[];
  readonly firings: readonly TriggerFiringRecord[];
  readonly catalog: readonly EventCatalogItem[];
  readonly presets: readonly TriggerPresetDefinition[];
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string;
  readonly busyById: Readonly<Record<string, boolean>>;
  readonly builderOpen: boolean;
  readonly editingTrigger: TriggerRecord | null;
  readonly defaultAutonomicId: string;
  readonly defaultConnectorId: string;
  /** A just-generated webhook signing secret awaiting the one-time dialog. Memory only. */
  readonly webhookSecretReveal: WebhookSecretReveal | null;
}

export interface TriggersStore extends Readable<TriggersStoreState> {
  rotateWebhookSecret: (id: string) => Promise<TriggerApiResult<TriggerMutationData>>;
  dismissWebhookSecret: () => void;
  load: (autonomicId?: string) => Promise<void>;
  loadFirings: (filter?: { readonly autonomicId?: string; readonly triggerId?: string; readonly limit?: number }) => Promise<void>;
  openCreate: (autonomicId?: string, connectorId?: string) => void;
  openEdit: (trigger: TriggerRecord) => void;
  openClone: (trigger: TriggerRecord) => void;
  closeBuilder: () => void;
  create: (payload: TriggerUpsertPayload) => Promise<TriggerApiResult<TriggerMutationData>>;
  update: (id: string, payload: Partial<TriggerUpsertPayload>) => Promise<TriggerApiResult<TriggerMutationData>>;
  toggle: (id: string, enabled: boolean) => Promise<TriggerApiResult<{ trigger: TriggerRecord }>>;
  remove: (id: string) => Promise<TriggerApiResult<{ deleted: boolean; id: string; autonomicId: string }>>;
  pollNow: (id: string) => Promise<TriggerApiResult<PollTriggerResult>>;
  runNow: (id: string, payload?: Readonly<Record<string, unknown>>) => Promise<TriggerApiResult<RunTriggerResult>>;
  testFire: (id: string) => Promise<TriggerApiResult<PollTriggerResult>>;
  simulate: (body: {
    readonly triggerId?: string;
    readonly draft?: TriggerUpsertPayload;
    readonly sampleEvent?: { readonly name?: string; readonly payload?: Readonly<Record<string, unknown>> };
    readonly includeRecorded?: boolean;
  }) => Promise<TriggerApiResult<SimulateTriggerResult>>;
}

export function createTriggersStore(): TriggersStore {
  const state = writable<TriggersStoreState>({
    items: [],
    firings: [],
    catalog: DEFAULT_EVENT_CATALOG,
    presets: DEFAULT_TRIGGER_PRESETS,
    loading: false,
    loaded: false,
    error: "",
    busyById: {},
    builderOpen: false,
    editingTrigger: null,
    defaultAutonomicId: "",
    defaultConnectorId: "",
    webhookSecretReveal: null,
  });

  let seq = 0;

  /** Open the one-time secret dialog when a response carries a freshly generated secret. */
  function revealSecret<T extends TriggerMutationData>(res: TriggerApiResult<T>): void {
    if (!res.ok || !res.data.signingSecret) return;
    const reveal = buildWebhookSecretReveal(res.data.trigger, res.data.signingSecret);
    state.update((s) => ({ ...s, webhookSecretReveal: reveal }));
  }

  function setBusy(id: string, busy: boolean): void {
    state.update((s) => {
      const next = { ...s.busyById };
      if (busy) next[id] = true;
      else delete next[id];
      return { ...s, busyById: next };
    });
  }

  async function load(autonomicId?: string): Promise<void> {
    const current = ++seq;
    state.update((s) => ({ ...s, loading: true, error: "" }));
    const [trigRes, fireRes] = await Promise.all([
      fetchTriggersApi(autonomicId),
      fetchTriggerFiringsApi({ ...(autonomicId ? { autonomicId } : {}), limit: 40 }),
    ]);
    if (current !== seq) return;
    if (trigRes.ok) {
      state.update((s) => ({
        ...s,
        items: trigRes.data.triggers,
        catalog: trigRes.data.catalog.length > 0 ? trigRes.data.catalog : DEFAULT_EVENT_CATALOG,
        presets: trigRes.data.presets && trigRes.data.presets.length > 0 ? trigRes.data.presets : DEFAULT_TRIGGER_PRESETS,
        firings: fireRes.ok ? fireRes.data.firings : s.firings,
        loading: false,
        loaded: true,
        error: "",
      }));
    } else {
      state.update((s) => ({ ...s, loading: false, loaded: true, error: trigRes.error }));
    }
  }

  async function loadFirings(filter: { readonly autonomicId?: string; readonly triggerId?: string; readonly limit?: number } = {}): Promise<void> {
    const res = await fetchTriggerFiringsApi(filter);
    if (res.ok) {
      state.update((s) => ({ ...s, firings: res.data.firings }));
    }
  }

  async function create(payload: TriggerUpsertPayload) {
    const res = await createTriggerApi(payload);
    if (res.ok) {
      state.update((s) => ({
        ...s,
        items: [...s.items.filter((i) => i.id !== res.data.trigger.id), res.data.trigger],
        builderOpen: false,
        editingTrigger: null,
        error: "",
      }));
      revealSecret(res);
    }
    return res;
  }

  async function update(id: string, payload: Partial<TriggerUpsertPayload>) {
    setBusy(id, true);
    const res = await updateTriggerApi(id, payload);
    setBusy(id, false);
    if (res.ok) {
      state.update((s) => ({
        ...s,
        items: s.items.map((i) => (i.id === id ? res.data.trigger : i)),
        builderOpen: false,
        editingTrigger: null,
        error: "",
      }));
      revealSecret(res);
    }
    return res;
  }

  async function rotateWebhookSecret(id: string) {
    setBusy(id, true);
    const res = await rotateWebhookSecretApi(id);
    setBusy(id, false);
    if (res.ok) {
      state.update((s) => ({
        ...s,
        items: s.items.map((i) => (i.id === id ? res.data.trigger : i)),
        error: "",
      }));
      revealSecret(res);
    }
    return res;
  }

  async function toggle(id: string, enabled: boolean) {
    setBusy(id, true);
    const res = await toggleTriggerApi(id, enabled);
    setBusy(id, false);
    if (res.ok) {
      state.update((s) => ({
        ...s,
        items: s.items.map((i) => (i.id === id ? res.data.trigger : i)),
        error: "",
      }));
    }
    return res;
  }

  async function remove(id: string) {
    setBusy(id, true);
    const res = await deleteTriggerApi(id);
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

  return {
    subscribe: state.subscribe,
    load,
    loadFirings,
    openCreate: (autonomicId = "", connectorId = "") =>
      state.update((s) => ({
        ...s,
        builderOpen: true,
        editingTrigger: null,
        defaultAutonomicId: autonomicId,
        defaultConnectorId: connectorId,
      })),
    openEdit: (trigger) =>
      state.update((s) => ({
        ...s,
        builderOpen: true,
        editingTrigger: trigger,
        defaultAutonomicId: trigger.autonomicId,
        defaultConnectorId: trigger.config.mcpPoll?.serverId ?? "",
      })),
    openClone: (trigger) =>
      state.update((s) => ({
        ...s,
        builderOpen: true,
        editingTrigger: {
          ...trigger,
          id: "",
          name: `${trigger.name} (copy)`,
          // A copy never shares the original's generated secret (it gets its own on save).
          config: cloneConfigWithoutGeneratedSecret(trigger),
        },
        defaultAutonomicId: trigger.autonomicId,
        defaultConnectorId: trigger.config.mcpPoll?.serverId ?? "",
      })),
    closeBuilder: () =>
      state.update((s) => ({
        ...s,
        builderOpen: false,
        editingTrigger: null,
        defaultConnectorId: "",
      })),
    create,
    update,
    rotateWebhookSecret,
    dismissWebhookSecret: () => state.update((s) => ({ ...s, webhookSecretReveal: null })),
    toggle,
    remove,
    pollNow: pollTriggerApi,
    runNow: runTriggerApi,
    testFire: testFireTriggerApi,
    simulate: simulateTriggerApi,
  };
}

export const triggersStore = createTriggersStore();
