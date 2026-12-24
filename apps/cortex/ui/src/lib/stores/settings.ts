/**
 * Shared settings store — backed by the server's canonical `/api/preferences`
 * endpoint (`services/preferences.ts`) with `localStorage` fallback & migration,
 * used by stage prompt, builder form, runner service, layout theme/motion, and settings page.
 *
 * Settings are initialised lazily (on first read) so they work in SSR/build
 * contexts where localStorage/fetch are unavailable.
 */
import { writable, get, type Writable } from "svelte/store";
import { CORTEX_SERVER_URL } from "../constants.js";
import { parseMotion, type MotionSetting } from "../motion.js";
import { parseTheme, type ThemeSetting } from "../theme.js";
import { normalizeToolPosture, type ToolPosture } from "../tool-posture.js";

export interface CortexSettings {
  defaultProvider: string;
  defaultModel: string;
  /** Default Tool Posture inherited by new chats and autonomics (`lib/tool-posture.ts`). */
  defaultToolPosture: ToolPosture;
  /**
   * Command the harness runs at the exit gate after a run edited workspace files (for example
   * `bun test`). Empty = none. Only set here: the server refuses it through ops (an agent cannot choose it).
   */
  verifyCommand: string;
  notificationLevel: "all" | "completions" | "failures" | "none";
  notificationsEnabled: boolean;
  runRetentionDays: number;
  debugMode: boolean;
  /** Settings · Appearance: follow the OS, or pin dark / light (`lib/theme.ts`). */
  theme: ThemeSetting;
  /** Override Ollama endpoint (empty = server default localhost:11434) */
  ollamaEndpoint: string;
  /** Fast/decision local Ollama model for Answer-for-me judgment fallback (empty = none). */
  fastOllamaModel: string;
  /** When false, hover/focus tooltips are suppressed app-wide (Tooltip component). */
  tooltipsEnabled: boolean;
  /** Settings · Motion: follow the OS setting, or reduce motion regardless (`lib/motion.ts`). */
  motion: MotionSetting;
  /** Whether the first-run onboarding walkthrough has been completed or skipped. */
  seenOnboarding: boolean;
  /** Last Cortex version whose "What's New" modal the user acknowledged (null = never). */
  lastSeenVersion: string | null;
}

export const DEFAULTS: CortexSettings = {
  defaultProvider: "anthropic",
  /** Empty → resolved live from the framework (`/api/models/:provider`
   * `default`) so it follows `PROVIDER_DEFAULT_MODELS` instead of drifting. */
  defaultModel: "",
  defaultToolPosture: "auto",
  verifyCommand: "",
  notificationLevel: "completions",
  notificationsEnabled: false,
  runRetentionDays: 30,
  debugMode: false,
  theme: "dark",
  ollamaEndpoint: "",
  fastOllamaModel: "",
  tooltipsEnabled: true,
  motion: "system",
  seenOnboarding: false,
  lastSeenVersion: null,
};

const STORAGE_KEY = "cortex-settings";
const NOTIFY_LEVELS = new Set<CortexSettings["notificationLevel"]>([
  "all",
  "completions",
  "failures",
  "none",
]);

/** Merge untrusted raw preference JSON onto a base settings snapshot cleanly. */
export function mergeSettings(base: CortexSettings, raw: unknown): CortexSettings {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ...base };
  const o = raw as Record<string, unknown>;
  const notify =
    typeof o.notificationLevel === "string" && NOTIFY_LEVELS.has(o.notificationLevel as CortexSettings["notificationLevel"])
      ? (o.notificationLevel as CortexSettings["notificationLevel"])
      : base.notificationLevel;
  const retention =
    typeof o.runRetentionDays === "number" && Number.isFinite(o.runRetentionDays)
      ? Math.max(1, Math.min(90, Math.round(o.runRetentionDays)))
      : base.runRetentionDays;
  return {
    defaultProvider: typeof o.defaultProvider === "string" && o.defaultProvider.trim() ? o.defaultProvider.trim() : base.defaultProvider,
    defaultModel: typeof o.defaultModel === "string" ? o.defaultModel : base.defaultModel,
    defaultToolPosture:
      o.defaultToolPosture !== undefined
        ? normalizeToolPosture(o.defaultToolPosture, base.defaultToolPosture)
        : base.defaultToolPosture,
    verifyCommand: typeof o.verifyCommand === "string" ? o.verifyCommand : base.verifyCommand,
    notificationLevel: notify,
    notificationsEnabled: typeof o.notificationsEnabled === "boolean" ? o.notificationsEnabled : base.notificationsEnabled,
    runRetentionDays: retention,
    debugMode: typeof o.debugMode === "boolean" ? o.debugMode : base.debugMode,
    theme: o.theme !== undefined ? parseTheme(o.theme) : base.theme,
    ollamaEndpoint: typeof o.ollamaEndpoint === "string" ? o.ollamaEndpoint : base.ollamaEndpoint,
    fastOllamaModel: typeof o.fastOllamaModel === "string" ? o.fastOllamaModel : base.fastOllamaModel,
    tooltipsEnabled: typeof o.tooltipsEnabled === "boolean" ? o.tooltipsEnabled : base.tooltipsEnabled,
    motion: o.motion !== undefined ? parseMotion(o.motion) : base.motion,
    seenOnboarding: typeof o.seenOnboarding === "boolean" ? o.seenOnboarding : base.seenOnboarding,
    lastSeenVersion:
      o.lastSeenVersion === null
        ? null
        : typeof o.lastSeenVersion === "string" && o.lastSeenVersion.trim()
          ? o.lastSeenVersion.trim()
          : base.lastSeenVersion,
  };
}

/** Public API of the settings singleton — explicit typing avoids Svelte/TS inference gaps on `.get()` / `.save()`. */
export type CortexSettingsStore = {
  subscribe: Writable<CortexSettings>["subscribe"];
  init: () => void;
  save: (patch: Partial<CortexSettings>) => void;
  applyRemote: (raw: unknown) => void;
  syncFromServer: (fetchImpl?: typeof fetch) => Promise<CortexSettings>;
  /**
   * Settings after the first server hydration (the saved defaults, not the boot `DEFAULTS`). Memoised
   * and never rejects (offline keeps the local copy), so every seeder of provider/model/endpoint defaults
   * awaits this instead of reading `get()` while the first `/api/preferences` fetch is still in flight.
   */
  ready: () => Promise<CortexSettings>;
  reset: () => void;
  get: () => CortexSettings;
};

function persistLocal(next: CortexSettings): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* storage quota */
  }
}

function readLocalRaw(): { readonly hasLocal: boolean; readonly settings: CortexSettings } {
  if (typeof localStorage === "undefined") return { hasLocal: false, settings: { ...DEFAULTS } };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { hasLocal: false, settings: { ...DEFAULTS } };
    return { hasLocal: true, settings: mergeSettings(DEFAULTS, JSON.parse(raw)) };
  } catch {
    return { hasLocal: false, settings: { ...DEFAULTS } };
  }
}

function load(): CortexSettings {
  return readLocalRaw().settings;
}

function resolveFetch(fetchImpl?: typeof fetch): typeof fetch | undefined {
  if (fetchImpl) return fetchImpl;
  return typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined;
}

function createSettingsStore(): CortexSettingsStore {
  const store = writable<CortexSettings>({ ...DEFAULTS });
  let initialised = false;

  function init() {
    if (initialised) return;
    initialised = true;
    store.set(load());
  }

  function applyRemote(raw: unknown) {
    if (!initialised) init();
    store.update((s) => {
      const next = mergeSettings(s, raw);
      persistLocal(next);
      return next;
    });
  }

  function pushPatch(patch: Partial<CortexSettings>): void {
    const f = resolveFetch();
    if (!f) return;
    void f(`${CORTEX_SERVER_URL}/api/preferences`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    })
      .then(async (res) => {
        if (!res.ok) return;
        const body = (await res.json()) as { preferences?: unknown };
        if (body?.preferences) applyRemote(body.preferences);
      })
      .catch(() => {
        /* offline or test context: localStorage keeps the value */
      });
  }

  function save(patch: Partial<CortexSettings>) {
    if (!initialised) init();
    store.update((s) => {
      const next = mergeSettings(s, patch);
      persistLocal(next);
      return next;
    });
    pushPatch(patch);
  }

  async function syncFromServer(fetchImpl?: typeof fetch): Promise<CortexSettings> {
    if (!initialised) init();
    const f = resolveFetch(fetchImpl);
    if (!f) return get(store);
    try {
      const res = await f(`${CORTEX_SERVER_URL}/api/preferences`);
      if (!res.ok) return get(store);
      const body = (await res.json()) as { preferences?: unknown; persisted?: boolean };
      if (body.persisted === false) {
        const local = readLocalRaw();
        if (local.hasLocal) {
          const migrate = await f(`${CORTEX_SERVER_URL}/api/preferences`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(local.settings),
          });
          if (migrate.ok) {
            const migrated = (await migrate.json()) as { preferences?: unknown };
            if (migrated.preferences) applyRemote(migrated.preferences);
            return get(store);
          }
        }
      }
      if (body.preferences) applyRemote(body.preferences);
    } catch {
      /* offline or unreachable: keep localStorage copy */
    }
    return get(store);
  }

  let hydration: Promise<CortexSettings> | undefined;
  function ready(): Promise<CortexSettings> {
    hydration ??= syncFromServer();
    return hydration;
  }

  function reset() {
    initialised = true;
    store.set({ ...DEFAULTS });
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(STORAGE_KEY);
    }
    const f = resolveFetch();
    if (f) {
      void f(`${CORTEX_SERVER_URL}/api/preferences/reset`, { method: "POST" }).catch(() => {
        /* offline or unreachable */
      });
    }
  }

  return {
    subscribe: store.subscribe,
    /** Call once when the component/store mounts in the browser. */
    init,
    save,
    applyRemote,
    syncFromServer,
    ready,
    reset,
    /** Always returns up-to-date settings; lazy-initialises from localStorage on first call. */
    get: () => {
      if (!initialised) init();
      return get(store);
    },
  };
}

export const settings = createSettingsStore();

/** Convenience: read the current default provider without subscribing. */
export function getDefaultProvider(): string {
  return settings.get().defaultProvider;
}

/** Convenience: read the current default model without subscribing. */
export function getDefaultModel(): string {
  return settings.get().defaultModel;
}

/** Convenience: read the current default Tool Posture without subscribing. */
export function getDefaultToolPosture(): ToolPosture {
  return settings.get().defaultToolPosture;
}
