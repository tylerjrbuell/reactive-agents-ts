/**
 * Export and import of saved prompts, the UI side. The file format, validation and the import plan are the
 * server's (`server/services/prompt-file.ts`, `prompt-import.ts`); this module calls the three routes
 * (`POST /api/prompts/export`, `/import/preview`, `/import`) and words what they return. Pure rules plus
 * injectable-fetch calls (never throw), so the drawer stays thin.
 */
import { CORTEX_SERVER_URL } from "$lib/constants.js";
import { choicesBody, parsePlanView, type ChoicesView, type VariablesPlanView } from "$lib/variables-transfer.js";

/** What to do when an imported prompt's name is already saved. */
export type Collision = "skip" | "rename" | "overwrite";

/** The collision choices, in the order the picker lists them. */
export const COLLISION_OPTIONS: readonly { readonly value: Collision; readonly label: string; readonly description: string }[] = [
  { value: "skip", label: "Skip it", description: "Keep the saved prompt, do not import the one with the same name." },
  { value: "rename", label: "Keep both", description: "Import it as “name (2)”." },
  { value: "overwrite", label: "Replace it", description: "Replace the saved prompt; its use count stays." },
];

export type ImportAction = "create" | "skip" | "rename" | "overwrite";
export type UnsatisfiedKind = "tool" | "mcp-tool" | "mcp-server" | "strategy" | "provider";

export interface UnsatisfiedItem {
  readonly kind: UnsatisfiedKind;
  readonly name: string;
}

/** One prompt of the plan, as the preview shows it. */
export interface PlanItemView {
  readonly action: ImportAction;
  readonly name: string;
  readonly finalName: string;
  readonly type: string;
  readonly unsatisfied: readonly UnsatisfiedItem[];
  readonly attachedByName: readonly string[];
}

/** The server's plan for a file. */
export interface ImportPlanView {
  readonly collision: Collision;
  readonly items: readonly PlanItemView[];
  readonly counts: Readonly<Record<ImportAction, number>>;
}

/** A prompt in the file that cannot be imported. */
export interface FileProblem {
  readonly position: number;
  readonly name?: string;
  readonly message: string;
}

export interface PreviewView {
  readonly plan: ImportPlanView;
  readonly problems: readonly FileProblem[];
  /** The plan for the file's variables (the same shape in every import); absent when the file has none. */
  readonly variables?: VariablesPlanView;
}

export interface AppliedView extends PreviewView {
  readonly outcome: {
    readonly created: number;
    readonly renamed: number;
    readonly overwritten: number;
    readonly skipped: number;
    /** What the variables plan wrote, when one was applied with the prompts. */
    readonly variables?: { readonly created: number; readonly overwritten: number };
  };
}

/** A failed call: the sentence to show, and the server's reason code when it gave one. */
export interface TransferFailure {
  readonly error: string;
  readonly reason?: string;
  readonly problems?: readonly FileProblem[];
}

export type TransferResult<T> = { readonly ok: true; readonly value: T } | ({ readonly ok: false } & TransferFailure);

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;
const defaultFetch: FetchImpl = (u, i) => fetch(u, i);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const KINDS: ReadonlySet<string> = new Set<UnsatisfiedKind>(["tool", "mcp-tool", "mcp-server", "strategy", "provider"]);
const ACTIONS: ReadonlySet<string> = new Set<ImportAction>(["create", "skip", "rename", "overwrite"]);

function problemsOf(v: unknown): FileProblem[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isRecord).map((p) => ({
    position: typeof p.position === "number" ? p.position : 0,
    ...(typeof p.name === "string" && p.name !== "" ? { name: p.name } : {}),
    message: text(p.message),
  }));
}

function planOf(v: unknown): ImportPlanView | undefined {
  if (!isRecord(v) || !Array.isArray(v.items) || !isRecord(v.counts)) return undefined;
  const collision: Collision = v.collision === "rename" || v.collision === "overwrite" ? v.collision : "skip";
  const items: PlanItemView[] = [];
  for (const raw of v.items) {
    if (!isRecord(raw) || typeof raw.action !== "string" || !ACTIONS.has(raw.action)) return undefined;
    items.push({
      action: raw.action as ImportAction,
      name: text(raw.name),
      finalName: text(raw.finalName),
      type: text(raw.type),
      unsatisfied: (Array.isArray(raw.unsatisfied) ? raw.unsatisfied : [])
        .filter(isRecord)
        .filter((u) => typeof u.kind === "string" && KINDS.has(u.kind) && typeof u.name === "string")
        .map((u) => ({ kind: u.kind as UnsatisfiedKind, name: text(u.name) })),
      attachedByName: (Array.isArray(raw.attachedByName) ? raw.attachedByName : []).filter((n): n is string => typeof n === "string"),
    });
  }
  const c = v.counts;
  const n = (k: ImportAction): number => (isRecord(c) && typeof c[k] === "number" ? (c[k] as number) : 0);
  return { collision, items, counts: { create: n("create"), skip: n("skip"), rename: n("rename"), overwrite: n("overwrite") } };
}

/** POST `body` as JSON; the parsed reply when `accept` takes it, else the server's sentence (shared by the other import and export calls). */
export async function call<T>(
  path: string,
  body: unknown,
  accept: (json: Record<string, unknown>) => T | undefined,
  fetchImpl: FetchImpl,
): Promise<TransferResult<T>> {
  try {
    const res = await fetchImpl(`${CORTEX_SERVER_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json: unknown = await res.json();
    const obj = isRecord(json) ? json : undefined;
    const value = res.ok && obj ? accept(obj) : undefined;
    if (value !== undefined) return { ok: true, value };
    const problems = problemsOf(obj?.problems);
    return {
      ok: false,
      error: typeof obj?.error === "string" ? obj.error : `Request failed (${res.status})`,
      ...(typeof obj?.reason === "string" ? { reason: obj.reason } : {}),
      ...(problems.length > 0 ? { problems } : {}),
    };
  } catch (e) {
    return { ok: false, error: isRecord(e) && typeof e.message === "string" ? e.message : String(e) };
  }
}

/**
 * The prompt file as pretty JSON text: the prompts with these ids, or every prompt when `ids` is absent.
 * With `includeVariables` the file also bundles the non-secret globals the prompts reference (secret names only).
 */
export function exportPromptFile(
  ids?: readonly number[],
  fetchImpl: FetchImpl = defaultFetch,
  options: { readonly includeVariables?: boolean } = {},
): Promise<TransferResult<string>> {
  const body = { ...(ids ? { ids } : {}), ...(options.includeVariables === true ? { includeVariables: true } : {}) };
  return call("/api/prompts/export", body, (j) => (j.format === "cortex-prompts" ? JSON.stringify(j, null, 2) : undefined), fetchImpl);
}

/** How many global variables (plain and secret) these prompts reference: what "Include referenced variables" would carry. 0 on any failure. */
export async function referencedVariableCount(ids?: readonly number[], fetchImpl: FetchImpl = defaultFetch): Promise<number> {
  const r = await call("/api/prompts/export/variables", ids ? { ids } : {}, (j) => (Array.isArray(j.notes) ? j.notes.length : undefined), fetchImpl);
  return r.ok ? r.value : 0;
}

/** The file's variables plan, when the response has one (the file bundles variables or its prompts reference any). */
const variablesOf = (j: Record<string, unknown>): { variables?: VariablesPlanView } => {
  const variables = parsePlanView(j.variables);
  return variables ? { variables } : {};
};

/** What importing `fileText` would do; changes nothing. `choices` decide the file's variables. */
export function previewPromptImport(
  fileText: string,
  collision: Collision,
  fetchImpl: FetchImpl = defaultFetch,
  choices?: ChoicesView,
): Promise<TransferResult<PreviewView>> {
  return call("/api/prompts/import/preview", { text: fileText, collision, ...(choices ? { variables: choicesBody(choices) } : {}) }, (j) => {
    const plan = planOf(j.plan);
    return plan ? { plan, problems: problemsOf(j.problems), ...variablesOf(j) } : undefined;
  }, fetchImpl);
}

/** Import `fileText`: the same plan the preview shows, applied all or nothing (variables included). */
export function applyPromptImport(
  fileText: string,
  collision: Collision,
  fetchImpl: FetchImpl = defaultFetch,
  choices?: ChoicesView,
): Promise<TransferResult<AppliedView>> {
  return call("/api/prompts/import", { text: fileText, collision, ...(choices ? { variables: choicesBody(choices) } : {}) }, (j) => {
    const plan = planOf(j.plan);
    const o = isRecord(j.outcome) ? j.outcome : undefined;
    if (!plan || !o) return undefined;
    const n = (k: string): number => (typeof o[k] === "number" ? (o[k] as number) : 0);
    const wrote = isRecord(o.variables) ? o.variables : undefined;
    return {
      plan,
      problems: problemsOf(j.problems),
      ...variablesOf(j),
      outcome: {
        created: n("created"),
        renamed: n("renamed"),
        overwritten: n("overwritten"),
        skipped: n("skipped"),
        ...(wrote ? { variables: { created: typeof wrote.created === "number" ? wrote.created : 0, overwritten: typeof wrote.overwritten === "number" ? wrote.overwritten : 0 } } : {}),
      },
    };
  }, fetchImpl);
}

/** Download name: `cortex-prompts-2026-12-01.json`, or `<prompt-name>.prompt.json` for one prompt. */
export function exportFileName(single: string | undefined, now: Date = new Date()): string {
  if (single !== undefined) {
    const slug = single.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    return `${slug || "prompt"}.prompt.json`;
  }
  return `cortex-prompts-${now.toISOString().slice(0, 10)}.json`;
}

/** The prompts one Export press covers: the selected ones, or every prompt when none is selected. */
export function exportIds(selected: ReadonlySet<number>, all: readonly { readonly id: number }[]): number[] {
  const picked = all.filter((p) => selected.has(p.id)).map((p) => p.id);
  return picked.length > 0 ? picked : all.map((p) => p.id);
}

/** Save `content` as a downloaded file (browser only). */
export function saveTextFile(fileName: string, content: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([content], { type: "application/json" }));
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(a.href);
}

const plural =(n: number, one: string, many: string = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** "2 new, 1 kept under a new name, 1 replaced, 3 skipped"; empty parts left out. */
export function planSummary(counts: Readonly<Record<ImportAction, number>>): string {
  const parts = [
    counts.create > 0 ? `${counts.create} new` : "",
    counts.rename > 0 ? `${counts.rename} saved under a new name` : "",
    counts.overwrite > 0 ? `${counts.overwrite} replaced` : "",
    counts.skip > 0 ? `${counts.skip} skipped` : "",
  ].filter((p) => p !== "");
  return parts.length > 0 ? parts.join(", ") : "Nothing to import";
}

/** How many prompts the import writes (everything but the skipped). */
export const importWriteCount = (counts: Readonly<Record<ImportAction, number>>): number => counts.create + counts.rename + counts.overwrite;

/** What the plan does with one prompt, in a few words. */
export function actionLine(item: PlanItemView): string {
  switch (item.action) {
    case "create":
      return "New prompt";
    case "skip":
      return "Skipped: a prompt with this name is saved";
    case "rename":
      return `Saved as “${item.finalName}”`;
    case "overwrite":
      return "Replaces the saved prompt";
  }
}

/** One group of attachments this machine lacks: a plain sentence and the names. */
export interface UnsatisfiedNote {
  readonly label: string;
  readonly items: readonly string[];
}

const UNSATISFIED_LABEL: Readonly<Record<UnsatisfiedKind, string>> = {
  tool: "Tools or toolsets not on this machine",
  "mcp-tool": "MCP tools whose server is not saved here",
  "mcp-server": "MCP servers not saved here",
  strategy: "Strategies this Cortex does not offer",
  provider: "Providers this Cortex does not offer",
};

/**
 * What the file attaches that this machine cannot satisfy, grouped like the agent import's notes
 * (`AgentImportNotes`). The prompts keep these attachments; a pick skips what is unavailable.
 */
export function unsatisfiedNotes(plan: ImportPlanView): UnsatisfiedNote[] {
  const byKind = new Map<UnsatisfiedKind, string[]>();
  for (const item of plan.items) {
    if (item.action === "skip") continue;
    for (const u of item.unsatisfied) {
      const list = byKind.get(u.kind) ?? [];
      if (!list.includes(u.name)) list.push(u.name);
      byKind.set(u.kind, list);
    }
  }
  return (Object.keys(UNSATISFIED_LABEL) as UnsatisfiedKind[])
    .filter((k) => byKind.has(k))
    .map((k) => ({ label: UNSATISFIED_LABEL[k], items: byKind.get(k) ?? [] }));
}

/** "Prompt 2 (Name): the type is not ..." for each prompt the file holds that cannot be imported. */
export function problemLines(problems: readonly FileProblem[]): string[] {
  return problems.map((p) => `Prompt ${p.position}${p.name ? ` (${p.name})` : ""}: ${p.message}`);
}

/** The toast title and message after an applied import. */
export function importedToast(o: AppliedView["outcome"]): { title: string; message: string } {
  const wrote = o.created + o.renamed + o.overwritten;
  return {
    title: wrote === 0 ? "Nothing imported" : `Imported ${plural(wrote, "prompt")}`,
    message: [
      planSummary({ create: o.created, rename: o.renamed, overwrite: o.overwritten, skip: o.skipped }),
      o.variables && o.variables.created + o.variables.overwritten > 0 ? `${plural(o.variables.created + o.variables.overwritten, "variable")} saved` : "",
    ]
      .filter((p) => p !== "")
      .join(", "),
  };
}

/** The sentence for a refused file or a failed call; lists why each prompt failed when the server said. */
export function transferFailureLines(f: TransferFailure): string[] {
  return [f.error, ...problemLines(f.problems ?? [])];
}
