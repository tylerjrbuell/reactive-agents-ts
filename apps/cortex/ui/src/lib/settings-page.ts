/**
 * Settings page rules (Bench spec section 8, Settings): the section nav, the
 * API key badges and what the Save button writes. Rendering lives in
 * `routes/settings/+page.svelte`.
 */
import type { CortexSettings } from "./stores/settings.js";
import type { IconName } from "./icons.js";

/** One entry of the Settings section nav; `id` is the section's element id. */
export interface SettingsSection {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
}

/** The Settings sections, in page order. */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  { id: "defaults", label: "Defaults", icon: "sliders" },
  { id: "providers", label: "Providers", icon: "key" },
  { id: "web-search", label: "Web search", icon: "search" },
  { id: "voice", label: "Voice", icon: "voice" },
  { id: "notifications", label: "Notifications", icon: "bell" },
  { id: "trust-rules", label: "Trust rules", icon: "shield" },
  { id: "budgets", label: "Budgets", icon: "dollar" },
  { id: "appearance", label: "Appearance", icon: "sun" },
  { id: "storage", label: "Storage", icon: "database" },
  { id: "developer", label: "Developer", icon: "code" },
  { id: "about", label: "About", icon: "info" },
];

/** The cloud providers whose keys `GET /api/health/providers` reports, with their env variable. */
export const KEYED_PROVIDERS: readonly { readonly key: string; readonly label: string; readonly env: string }[] = [
  { key: "anthropic", label: "Anthropic", env: "ANTHROPIC_API_KEY" },
  { key: "openai", label: "OpenAI", env: "OPENAI_API_KEY" },
  { key: "gemini", label: "Gemini", env: "GEMINI_API_KEY" },
];

/** One key badge: the provider, whether its key was found, and the badge text. */
export interface KeyBadge {
  readonly key: string;
  readonly tone: "ok" | "bad";
  readonly text: string;
}

/**
 * Badges for the providers the server reported, found keys first. A provider
 * the server did not report is left out (no claim either way).
 */
export function keyBadgesOf(health: Readonly<Record<string, string>>): KeyBadge[] {
  const badges: KeyBadge[] = [];
  for (const p of KEYED_PROVIDERS) {
    const status = health[p.key];
    if (status === "ok") badges.push({ key: p.key, tone: "ok", text: p.label });
    else if (status === "missing") badges.push({ key: p.key, tone: "bad", text: `${p.label} missing` });
  }
  return badges.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === "ok" ? -1 : 1));
}

/** The env variable that holds a provider's key, when Cortex knows it. */
export function keyEnvOf(provider: string): string | undefined {
  return KEYED_PROVIDERS.find((p) => p.key === provider)?.env;
}

/** Versions from `GET /api/health`, ready for Settings · About and the server row. */
export interface AboutVersions {
  /** `v0.18.0` (or null when the server did not say). */
  readonly cortex: string | null;
  /** Git short sha in a source checkout, else null. */
  readonly commit: string | null;
  /** `v0.18.0` for the framework runtime, or null. */
  readonly framework: string | null;
}

/**
 * Read the versions from a `/api/health` body: `cortexVersion` (older servers send
 * only `version`), `commit`, `frameworkVersion`.
 */
export function aboutVersionsOf(health: unknown): AboutVersions {
  const h = typeof health === "object" && health !== null ? (health as Record<string, unknown>) : {};
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
  const cortex = str(h.cortexVersion) ?? str(h.version);
  const framework = str(h.frameworkVersion);
  return {
    cortex: cortex ? `v${cortex}` : null,
    commit: str(h.commit),
    framework: framework ? `v${framework}` : null,
  };
}

/** Settings keys that apply immediately and must never be overwritten by a stale form Save. */
export type AppearanceKey = "theme" | "motion" | "seenOnboarding" | "lastSeenVersion";

/**
 * What Save writes: the form without the immediate-apply keys (`theme`, `motion`,
 * `seenOnboarding`, `lastSeenVersion`). Those are persisted the moment they change,
 * so a form opened earlier must not write a stale copy back over them.
 */
export function savePatchOf(form: CortexSettings): Omit<CortexSettings, AppearanceKey> {
  const {
    theme: _theme,
    motion: _motion,
    seenOnboarding: _seenOnboarding,
    lastSeenVersion: _lastSeenVersion,
    ...rest
  } = form;
  return rest;
}

/** Build the `POST /api/runs/prune` request body from retention days. */
export function pruneRunsPayload(retentionDays: number): { readonly olderThanHours: number } {
  const days = Number.isFinite(retentionDays) && retentionDays >= 1 ? Math.floor(retentionDays) : 1;
  return { olderThanHours: days * 24 };
}

/** Format the toast copy for a `POST /api/runs/prune` response (`{ ok: true, deleted }`). */
export function formatPrunedRunsToast(body: unknown): string {
  const rec = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const raw = typeof rec.deleted === "number" ? rec.deleted : typeof rec.pruned === "number" ? rec.pruned : 0;
  const count = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  if (count === 0) return "No old runs to prune";
  return count === 1 ? "Pruned 1 old run" : `Pruned ${count} old runs`;
}
