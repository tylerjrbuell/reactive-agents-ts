/**
 * The portable file for saved prompts: `{ format: "cortex-prompts", version: 1, exportedAt, prompts }`.
 *
 * Pure (no database, no clock unless passed): {@link promptsToFile} writes rows out, {@link parsePromptFile}
 * reads untrusted text back. The file is UNTRUSTED input: it is size and count capped, each field is
 * type-checked, strings are plain text only (control characters removed), attachments go through the one
 * validator `cleanAttachments`, and unknown fields are ignored, never read. Ids and usage counters are not
 * exported: a prompt imported on another machine starts with a clean history.
 */
import { cleanAttachments, isPromptType, type PromptAttachments, type PromptRow, type PromptType } from "../db/prompt-queries.js";
import type { VariableBlock } from "./variable-transfer.js";

/** The `format` value of every prompt file. */
export const PROMPT_FILE_FORMAT = "cortex-prompts";
/** The newest file version this build reads and writes. */
export const PROMPT_FILE_VERSION = 1;
/** Largest file text accepted, in bytes (the agent-file import uses the same cap). */
export const MAX_PROMPT_FILE_BYTES = 2_000_000;
/** Most prompts one file may carry. */
export const MAX_FILE_PROMPTS = 500;
const MAX_NAME = 200;
const MAX_BODY = 100_000;
const MAX_TAGS = 20;
const MAX_TAG = 50;
const MAX_SERVER_NAME = 200;

/** One prompt as written in the file. */
export interface PromptFileEntry {
  readonly name: string;
  readonly body: string;
  readonly type: PromptType;
  readonly tags: readonly string[];
  readonly attachments: PromptAttachments;
  /**
   * Names of the MCP servers in `attachments.mcpServerIds` (server ids are local to one machine), so an
   * import can attach a server of the same name. Absent when no attached id had a known name.
   */
  readonly mcpServerNames?: Readonly<Record<string, string>>;
}

/** The whole file. */
export interface PromptFile {
  readonly format: typeof PROMPT_FILE_FORMAT;
  readonly version: number;
  readonly exportedAt: string;
  readonly prompts: readonly PromptFileEntry[];
  /**
   * Optional: the non-secret globals the prompts reference (and secret NAMES), written only when the export
   * asked for them. Same version: an older reader ignores it, and a file without it imports as before.
   */
  readonly variables?: VariableBlock;
}

/** Why a whole file was refused. */
export type PromptFileReason = "too-large" | "not-json" | "not-a-prompt-file" | "unsupported-version" | "too-many-prompts" | "no-prompts";

/** A prompt in the file that cannot be imported (the rest still can). */
export interface PromptFileProblem {
  /** Position in the file's `prompts` list, from 1. */
  readonly position: number;
  /** The prompt's name when it had a readable one. */
  readonly name?: string;
  readonly message: string;
}

export type ParsedPromptFile =
  | {
      readonly ok: true;
      readonly prompts: readonly PromptFileEntry[];
      readonly problems: readonly PromptFileProblem[];
      /** The file's `variables` block, UNREAD (untrusted); `parseVariableBlock` validates it. Absent in an older file. */
      readonly variables?: unknown;
    }
  | {
      readonly ok: false;
      readonly reason: PromptFileReason;
      readonly message: string;
      /** Why each prompt failed, when the file was refused because none could import. */
      readonly problems?: readonly PromptFileProblem[];
    };

/** Plain text only: no NUL or other control characters except tab, newline and carriage return. */
export function plainText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

/** Tags of a stored row (a JSON array string) as a list; anything else is none. */
function tagsOfRow(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Rows to the file. `serverName` names a saved MCP server by id so an import elsewhere can find its
 * counterpart; `now` is the export time (injected for tests).
 */
export function promptsToFile(
  rows: readonly PromptRow[],
  options: { readonly serverName?: (id: string) => string | undefined; readonly now?: Date; readonly variables?: VariableBlock } = {},
): PromptFile {
  return {
    format: PROMPT_FILE_FORMAT,
    version: PROMPT_FILE_VERSION,
    exportedAt: (options.now ?? new Date()).toISOString(),
    ...(options.variables ? { variables: options.variables } : {}),
    prompts: rows.map((r) => {
      const names: Record<string, string> = {};
      for (const id of r.attachments.mcpServerIds) {
        const name = options.serverName?.(id);
        if (name !== undefined && name !== "") names[id] = name;
      }
      return {
        name: r.name,
        body: r.body,
        type: r.type,
        tags: tagsOfRow(r.tags),
        attachments: r.attachments,
        ...(Object.keys(names).length > 0 ? { mcpServerNames: names } : {}),
      };
    }),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function cleanTags(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const t of v) {
    if (typeof t !== "string") continue;
    const s = plainText(t).trim();
    if (s !== "" && s.length <= MAX_TAG && !out.includes(s)) out.push(s);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** Server names by id from the file, kept only for ids the attachments name; a `Map` so a hostile key such as `__proto__` is just data. */
function cleanServerNames(v: unknown, ids: readonly string[]): Record<string, string> | undefined {
  if (!isRecord(v)) return undefined;
  const out = new Map<string, string>();
  for (const id of ids) {
    const raw = Object.hasOwn(v, id) ? v[id] : undefined;
    if (typeof raw !== "string") continue;
    const name = plainText(raw).trim();
    if (name !== "" && name.length <= MAX_SERVER_NAME) out.set(id, name);
  }
  return out.size > 0 ? Object.fromEntries(out) : undefined;
}

function entryOf(raw: unknown, position: number): { entry: PromptFileEntry } | { problem: PromptFileProblem } {
  if (!isRecord(raw)) return { problem: { position, message: "Not a prompt object." } };
  const name = typeof raw.name === "string" ? plainText(raw.name).trim() : undefined;
  const problem = (message: string): { problem: PromptFileProblem } => ({
    problem: { position, ...(name ? { name } : {}), message },
  });
  if (raw.name !== undefined && name === undefined) return problem("The name is not text.");
  if (name !== undefined && name.length > MAX_NAME) return problem(`The name is longer than ${MAX_NAME} characters.`);
  if (typeof raw.body !== "string") return problem("The prompt text is missing.");
  const body = plainText(raw.body).trim();
  if (body === "") return problem("The prompt text is empty.");
  if (body.length > MAX_BODY) return problem(`The prompt text is longer than ${MAX_BODY} characters.`);
  if (raw.type !== undefined && !isPromptType(raw.type)) return problem("The type is not system, persona, task or snippet.");
  const attachments = cleanAttachments(raw.attachments);
  const mcpServerNames = cleanServerNames(raw.mcpServerNames, attachments.mcpServerIds);
  return {
    entry: {
      name: name ?? "",
      body,
      type: isPromptType(raw.type) ? raw.type : "snippet",
      tags: cleanTags(raw.tags),
      attachments,
      ...(mcpServerNames ? { mcpServerNames } : {}),
    },
  };
}

/**
 * Read a prompt file's text. A file that is too big, not JSON, not a Cortex prompt file, from a newer
 * version, over the prompt cap or empty is refused whole with a reason; an unreadable single prompt is
 * listed in `problems` and the others still import.
 */
export function parsePromptFile(text: string): ParsedPromptFile {
  if (Buffer.byteLength(text, "utf8") > MAX_PROMPT_FILE_BYTES) {
    return { ok: false, reason: "too-large", message: `The file is larger than ${MAX_PROMPT_FILE_BYTES / 1_000_000} MB.` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not-json", message: "The file is not valid JSON." };
  }
  if (!isRecord(json) || json.format !== PROMPT_FILE_FORMAT) {
    return { ok: false, reason: "not-a-prompt-file", message: 'This is not a Cortex prompt file (its "format" is not "cortex-prompts").' };
  }
  const version = json.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    return { ok: false, reason: "not-a-prompt-file", message: "The file has no valid version number." };
  }
  if (version > PROMPT_FILE_VERSION) {
    return {
      ok: false,
      reason: "unsupported-version",
      message: `The file is version ${version}; this Cortex reads up to version ${PROMPT_FILE_VERSION}. Update Cortex to import it.`,
    };
  }
  if (!Array.isArray(json.prompts)) {
    return { ok: false, reason: "not-a-prompt-file", message: 'The file has no "prompts" list.' };
  }
  if (json.prompts.length > MAX_FILE_PROMPTS) {
    return {
      ok: false,
      reason: "too-many-prompts",
      message: `The file holds ${json.prompts.length} prompts; the limit is ${MAX_FILE_PROMPTS}.`,
    };
  }
  const prompts: PromptFileEntry[] = [];
  const problems: PromptFileProblem[] = [];
  json.prompts.forEach((raw: unknown, i: number) => {
    const r = entryOf(raw, i + 1);
    if ("entry" in r) prompts.push(r.entry);
    else problems.push(r.problem);
  });
  if (prompts.length === 0) {
    return {
      ok: false,
      reason: "no-prompts",
      message: json.prompts.length === 0 ? "The file holds no prompts." : "None of the prompts in the file can be imported.",
      ...(problems.length > 0 ? { problems } : {}),
    };
  }
  return { ok: true, prompts, problems, ...(json.variables !== undefined ? { variables: json.variables } : {}) };
}
