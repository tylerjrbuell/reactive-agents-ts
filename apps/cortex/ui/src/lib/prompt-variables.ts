/**
 * Fill a saved prompt's `{{name}}` placeholders at pick time. Same grammar as run-time templates
 * (`template/scan-template-vars.ts`, mirrored by the server resolver): `{{ name }}` with word/dot
 * characters; the reserved `secret.` namespace is never asked for and never substituted here.
 */
import { scanTemplateVars, TEMPLATE_TOKEN } from "./template/scan-template-vars.js";

/** Ordered, unique variable names in `body` (secret tokens excluded). */
export function promptVariables(body: string): string[] {
  return scanTemplateVars(body);
}

/**
 * Substitute `values` into `body` in one pass. A name with no value stays as its placeholder,
 * values are inserted literally (no `$` patterns, no recursive expansion).
 */
export function fillPrompt(body: string, values: Readonly<Record<string, string>>): string {
  return body.replace(new RegExp(TEMPLATE_TOKEN.source, "g"), (full, name: string) =>
    !name.startsWith("secret.") && Object.hasOwn(values, name) ? values[name]! : full,
  );
}

/** Minimal storage surface (`localStorage` or a test double). */
export interface ValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** `localStorage` key holding the last value used per variable name. */
export const PROMPT_VALUES_KEY = "cortex:prompt-variable-values";

const browserStorage = (): ValueStorage | undefined => (typeof localStorage === "undefined" ? undefined : localStorage);

/** Last-used value per variable name; empty when nothing is stored or storage fails. */
export function loadLastValues(storage: ValueStorage | undefined = browserStorage()): Record<string, string> {
  try {
    const raw = storage?.getItem(PROMPT_VALUES_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) if (typeof v === "string") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

/** Merge `values` over the stored last-used values. Storage failures are ignored. */
export function saveLastValues(values: Readonly<Record<string, string>>, storage: ValueStorage | undefined = browserStorage()): void {
  try {
    storage?.setItem(PROMPT_VALUES_KEY, JSON.stringify({ ...loadLastValues(storage), ...values }));
  } catch {
    /* private mode / quota: defaults just will not persist */
  }
}

/** Injectable seams of the pick flow. */
export interface PickDeps {
  storage?: ValueStorage;
  /**
   * Ask the user for each name (defaults pre-filled); resolve to values, or null on cancel.
   * `fromGlobal` lists the names the server already filled (a global or built-in), for display.
   */
  ask: (names: string[], defaults: Record<string, string>, fromGlobal?: string[]) => Promise<Record<string, string> | null>;
  /**
   * The values the server already has for these names (`lookupKnownValues`). Those are filled and not
   * asked for; only the rest is. Absent: everything is asked, as before.
   */
  known?: (names: string[]) => Promise<Record<string, string>>;
}

/**
 * The pick flow: no placeholders inserts the body as-is without asking; otherwise ask for the names
 * the server cannot supply, then fill and remember the values. Returns the text to insert, or null
 * when the user cancelled.
 */
export async function resolvePickedPrompt(body: string, deps: PickDeps): Promise<string | null> {
  const names = promptVariables(body);
  if (names.length === 0) return body;
  const known = (await deps.known?.(names).catch(() => ({}))) ?? {};
  const fromGlobal = names.filter((n) => Object.hasOwn(known, n));
  const missing = names.filter((n) => !Object.hasOwn(known, n));
  if (missing.length === 0) return fillPrompt(body, known);
  const last = loadLastValues(deps.storage);
  const defaults: Record<string, string> = {};
  for (const n of missing) defaults[n] = last[n] ?? "";
  const values = await deps.ask(missing, defaults, fromGlobal);
  if (values === null) return null;
  saveLastValues(values, deps.storage);
  return fillPrompt(body, { ...known, ...values });
}
