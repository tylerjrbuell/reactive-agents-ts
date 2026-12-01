/**
 * The `cortex-variables` file, the UI side: export the whole Variables list, preview and apply an import.
 * The plan and the choices are `variables-transfer.ts`; the format, validation and apply are the server's
 * (`GET /api/variables/export`, `POST /api/variables/import/preview` and `/import`). Injectable fetch, never throws.
 */
import { CORTEX_SERVER_URL } from "$lib/constants.js";
import { call, type TransferResult } from "$lib/prompt-transfer.js";
import { choicesBody, parsePlanView, type ChoicesView, type VariablesPlanView } from "$lib/variables-transfer.js";

/** What an applied variables import did. */
export interface VariablesApplied {
  readonly created: number;
  readonly overwritten: number;
}

/** A variables file's preview. */
export interface VariablesPreview {
  readonly plan: VariablesPlanView;
  readonly problems: readonly { readonly position: number; readonly name?: string; readonly message: string }[];
}

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;
const defaultFetch: FetchImpl = (u, i) => fetch(u, i);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The whole Variables list as a `cortex-variables` file (pretty JSON text). Secrets are names only. */
export async function exportVariablesFile(fetchImpl: FetchImpl = defaultFetch): Promise<TransferResult<string>> {
  try {
    const res = await fetchImpl(`${CORTEX_SERVER_URL}/api/variables/export`, { method: "GET" });
    const json: unknown = await res.json();
    if (res.ok && isRecord(json) && json.format === "cortex-variables") return { ok: true, value: JSON.stringify(json, null, 2) };
    return { ok: false, error: isRecord(json) && typeof json.error === "string" ? json.error : `Request failed (${res.status})` };
  } catch (e) {
    return { ok: false, error: isRecord(e) && typeof e.message === "string" ? e.message : String(e) };
  }
}

const problemsOf = (v: unknown): VariablesPreview["problems"] =>
  (Array.isArray(v) ? v : []).filter(isRecord).map((p) => ({
    position: typeof p.position === "number" ? p.position : 0,
    ...(typeof p.name === "string" && p.name !== "" ? { name: p.name } : {}),
    message: typeof p.message === "string" ? p.message : "",
  }));

/** What importing `fileText` would do; changes nothing. */
export function previewVariablesImport(fileText: string, choices: ChoicesView, fetchImpl: FetchImpl = defaultFetch): Promise<TransferResult<VariablesPreview>> {
  return call("/api/variables/import/preview", { text: fileText, choices: choicesBody(choices) }, (j) => {
    const plan = parsePlanView(j.plan);
    return plan ? { plan, problems: problemsOf(j.problems) } : undefined;
  }, fetchImpl);
}

/** Import `fileText`: the same plan the preview shows, applied all or nothing. */
export function applyVariablesImport(fileText: string, choices: ChoicesView, fetchImpl: FetchImpl = defaultFetch): Promise<TransferResult<VariablesApplied>> {
  return call("/api/variables/import", { text: fileText, choices: choicesBody(choices) }, (j) => {
    const o = isRecord(j.outcome) ? j.outcome : undefined;
    return o ? { created: typeof o.created === "number" ? o.created : 0, overwritten: typeof o.overwritten === "number" ? o.overwritten : 0 } : undefined;
  }, fetchImpl);
}

/** Download name: `cortex-variables-2026-12-01.json`. */
export const variablesFileName = (now: Date = new Date()): string => `cortex-variables-${now.toISOString().slice(0, 10)}.json`;
