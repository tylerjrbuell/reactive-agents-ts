/**
 * JSON Schema coercion, brace-free plain-prose help formatting, and payload
 * assembly for `rax cortex <noun> [verb]` operations.
 */
import { readFileSync } from "node:fs";
import {
  camelToKebab,
  findPrimaryIdField,
  formatHealError,
  matchSchemaProperty,
  suggestFlag,
} from "./cortex-ops-heal.js";

/** Minimal JSON Schema property subset returned by `GET /api/ops`. */
export interface JsonSchemaProperty {
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly enum?: readonly unknown[];
  readonly items?: JsonSchemaProperty;
  readonly anyOf?: readonly JsonSchemaProperty[];
  readonly oneOf?: readonly JsonSchemaProperty[];
}

/** Minimal JSON Schema object returned by `GET /api/ops`. */
export interface JsonSchemaObject {
  readonly type?: string;
  readonly properties?: Readonly<Record<string, JsonSchemaProperty>>;
  readonly required?: readonly string[];
}

/** Single operation descriptor returned by `GET /api/ops`. */
export interface CortexOpCatalogItem {
  readonly id: string;
  readonly summary: string;
  readonly effect: "read" | "write" | "destructive";
  readonly offerable?: boolean;
  readonly jsonSchema: JsonSchemaObject;
}

/** Parsed `--flag` token from raw CLI arguments. */
export interface ParsedFlag {
  readonly rawName: string;
  readonly value: string | boolean;
  readonly inlineEquals: boolean;
}

/** Unwrap optional/nullable `anyOf`/`oneOf` JSON Schema nodes to find the effective type. */
export function resolveSchemaType(prop: JsonSchemaProperty | undefined): string {
  if (prop === undefined) return "string";
  if (typeof prop.type === "string") return prop.type;
  if (Array.isArray(prop.type)) {
    const nonNull = prop.type.find((t) => t !== "null");
    if (nonNull !== undefined) return nonNull;
  }
  const union = prop.anyOf ?? prop.oneOf;
  if (union !== undefined) {
    for (const branch of union) {
      if (branch.type !== "null") {
        const inner = resolveSchemaType(branch);
        if (inner !== "null") return inner;
      }
    }
  }
  return "string";
}

/** Coerce a raw CLI flag value using its JSON Schema property definition. */
export function coerceFlagValue(
  raw: string | boolean,
  prop: JsonSchemaProperty | undefined,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string } {
  const kind = resolveSchemaType(prop);

  if (kind === "boolean") {
    if (typeof raw === "boolean") return { ok: true, value: raw };
    const lower = raw.toLowerCase();
    if (lower === "true" || lower === "1" || lower === "yes") return { ok: true, value: true };
    if (lower === "false" || lower === "0" || lower === "no") return { ok: true, value: false };
    return { ok: false, message: `Expected boolean (true/false), got "${raw}".` };
  }
  if (typeof raw === "boolean") return { ok: false, message: `Expected ${kind} value.` };

  if (kind === "number" || kind === "integer") {
    const num = Number(raw);
    if (raw.trim() === "" || Number.isNaN(num)) {
      return { ok: false, message: `Expected ${kind}, got "${raw}".` };
    }
    if (kind === "integer" && !Number.isInteger(num)) {
      return { ok: false, message: `Expected integer, got "${raw}".` };
    }
    return { ok: true, value: num };
  }

  if (kind === "array") {
    if (raw.trim().startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) return { ok: true, value: parsed };
      } catch {
        return { ok: false, message: `Invalid JSON array: "${raw}".` };
      }
    }
    const items: unknown[] = [];
    for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
      const coerced = coerceFlagValue(part, prop?.items);
      if (!coerced.ok) return coerced;
      items.push(coerced.value);
    }
    return { ok: true, value: items };
  }

  if (kind === "object") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ok: true, value: parsed };
      }
      return { ok: false, message: `Expected JSON object, got "${raw}".` };
    } catch {
      return { ok: false, message: `Invalid JSON object: "${raw}".` };
    }
  }

  return { ok: true, value: raw };
}

function stripBraces(text: string): string {
  return text.replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
}

function extractEnumValues(prop: JsonSchemaProperty): readonly string[] | undefined {
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum.map(String);
  for (const branch of prop.anyOf ?? prop.oneOf ?? []) {
    const vals = extractEnumValues(branch);
    if (vals !== undefined) return vals;
  }
  return undefined;
}

/** Render brace-free plain-prose help for a single `CortexOp`. */
export function renderOpHelp(op: CortexOpCatalogItem): string {
  const [noun, verb] = op.id.split(".");
  const props = op.jsonSchema.properties ?? {};
  const required = new Set(op.jsonSchema.required ?? []);
  const propEntries = Object.entries(props);
  const lines: string[] = [
    `rax cortex ${noun} ${verb} — ${stripBraces(op.summary)}`,
    `Effect: ${op.effect}`,
    "",
  ];

  if (propEntries.length === 0) {
    lines.push("Flags: none");
  } else {
    lines.push("Flags:");
    for (const [name, prop] of propEntries) {
      const flagName = `--${camelToKebab(name)}`;
      const typeLabel = resolveSchemaType(prop);
      const reqLabel = required.has(name) ? "required" : "optional";
      const enumVals = extractEnumValues(prop);
      const enumNote = enumVals ? ` one of: ${enumVals.join(", ")}` : "";
      const desc = prop.description ? ` — ${stripBraces(prop.description)}` : "";
      lines.push(`  ${flagName}  ${typeLabel}, ${reqLabel}${enumNote}${desc}`);
    }
  }

  if (op.offerable === true) {
    lines.push(
      "",
      "Offer mode: pass --offer to propose a 1-click creation card in Cortex UI without mutating state.",
      "Common flags: --offer, --json, --input @file|-, --url <url>, --help",
    );
  } else {
    lines.push("", "Common flags: --json, --input @file|-, --url <url>, --help");
  }
  const primaryId = findPrimaryIdField(op.jsonSchema);
  const exampleTarget =
    primaryId !== undefined && required.has(primaryId)
      ? ` --${camelToKebab(primaryId)} VALUE`
      : "";
  lines.push(`Example: rax cortex ${noun} ${verb}${exampleTarget} --json`);
  if (op.offerable === true) {
    lines.push(`Offer example: rax cortex ${noun} ${verb} --offer${exampleTarget}`);
  }
  return lines.join("\n");
}

/** Render brace-free plain-prose help listing all verbs for a noun. */
export function renderNounHelp(noun: string, ops: readonly CortexOpCatalogItem[]): string {
  const lines: string[] = [`rax cortex ${noun} — available operations`, ""];
  for (const op of ops) {
    const verb = op.id.split(".")[1] ?? op.id;
    lines.push(`  ${verb.padEnd(18)} [${op.effect}] ${stripBraces(op.summary)}`);
  }
  lines.push("", `Run 'rax cortex ${noun} <verb> --help' for flags and examples.`);
  return lines.join("\n");
}

function replaceFlagInArgv(argv: readonly string[], badRawName: string, suggestedFlag: string): string {
  const replaced = argv.map((token) => {
    if (token === `--${badRawName}`) return `--${suggestedFlag}`;
    if (token.startsWith(`--${badRawName}=`)) {
      return `--${suggestedFlag}=${token.slice(`--${badRawName}=`.length)}`;
    }
    return token;
  });
  return `rax cortex ${replaced.join(" ")}`;
}

const ID_ALIAS_NAMES: ReadonlySet<string> = new Set(["id", "botid", "autonomicid", "triggerid", "reflexid"]);

function normaliseIdName(name: string): string {
  return name.replace(/-/g, "").toLowerCase();
}

/**
 * Map an id-style flag (`--id`, `--bot-id`, `--autonomic-id`, `--trigger-id`,
 * `--reflex-id`) to the single id-style property the op schema declares.
 * Returns `undefined` when the flag is not an id alias, or when zero or several
 * candidates exist, or the only candidate was already supplied explicitly.
 */
export function resolveIdAlias(
  rawFlag: string,
  schema: { readonly properties?: Readonly<Record<string, unknown>> },
  supplied: ReadonlySet<string>,
): string | undefined {
  if (!ID_ALIAS_NAMES.has(normaliseIdName(rawFlag))) return undefined;
  const candidates = Object.keys(schema.properties ?? {}).filter((key) => ID_ALIAS_NAMES.has(normaliseIdName(key)));
  if (candidates.length !== 1) return undefined;
  const [only] = candidates;
  return only !== undefined && !supplied.has(only) ? only : undefined;
}

/** Assemble a validated request payload from `--input`, positional-arg recovery, and flags. */
export async function assembleOpPayload(params: {
  readonly op: CortexOpCatalogItem;
  readonly noun: string;
  readonly verb: string;
  readonly argv: readonly string[];
  readonly inputSource?: string;
  readonly extraPositionals: readonly string[];
  readonly flags: readonly ParsedFlag[];
  readonly readStdin: () => Promise<string>;
}): Promise<{ readonly ok: true; readonly payload: Record<string, unknown> } | { readonly ok: false; readonly error: string }> {
  const { op, noun, verb, argv, inputSource, extraPositionals, flags, readStdin } = params;
  const helpCmd = `rax cortex ${noun} ${verb} --help`;
  const payload: Record<string, unknown> = {};

  if (inputSource !== undefined) {
    let rawJsonText: string;
    try {
      rawJsonText =
        inputSource === "-"
          ? await readStdin()
          : readFileSync(inputSource.startsWith("@") ? inputSource.slice(1) : inputSource, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: formatHealError(`Could not read --input "${inputSource}": ${msg}`, undefined, helpCmd) };
    }
    try {
      const parsedInput: unknown = JSON.parse(rawJsonText);
      if (parsedInput === null || typeof parsedInput !== "object" || Array.isArray(parsedInput)) {
        return { ok: false, error: formatHealError("--input JSON must be an object.", undefined, helpCmd) };
      }
      Object.assign(payload, parsedInput as Record<string, unknown>);
    } catch {
      return { ok: false, error: formatHealError("--input must contain valid JSON.", undefined, helpCmd) };
    }
  }

  if (extraPositionals.length === 1) {
    const primaryField = findPrimaryIdField(op.jsonSchema);
    if (primaryField === undefined) {
      return { ok: false, error: formatHealError(`Unexpected positional argument "${extraPositionals[0]}".`, undefined, helpCmd) };
    }
    if (!(primaryField in payload)) {
      const coerced = coerceFlagValue(extraPositionals[0]!, op.jsonSchema.properties?.[primaryField]);
      if (!coerced.ok) {
        return { ok: false, error: formatHealError(`Invalid value for "${primaryField}": ${coerced.message}`, undefined, helpCmd) };
      }
      payload[primaryField] = coerced.value;
    }
  } else if (extraPositionals.length > 1) {
    return { ok: false, error: formatHealError(`Too many positional arguments: ${extraPositionals.join(" ")}`, undefined, helpCmd) };
  }

  const props = op.jsonSchema.properties ?? {};
  const suppliedProps = new Set<string>(Object.keys(payload));
  for (const flag of flags) {
    const direct = matchSchemaProperty(flag.rawName, op.jsonSchema);
    if (direct !== undefined) suppliedProps.add(direct);
  }
  for (const flag of flags) {
    let matchedProp =
      matchSchemaProperty(flag.rawName, op.jsonSchema) ??
      resolveIdAlias(flag.rawName, op.jsonSchema, suppliedProps);
    let flagValue: string | boolean = flag.value;

    if (matchedProp === undefined && flag.rawName.startsWith("no-") && flag.value === true) {
      const baseProp = matchSchemaProperty(flag.rawName.slice(3), op.jsonSchema);
      if (baseProp !== undefined && resolveSchemaType(props[baseProp]) === "boolean") {
        matchedProp = baseProp;
        flagValue = false;
      }
    }

    if (matchedProp === undefined) {
      const suggestion = suggestFlag(flag.rawName, op.jsonSchema);
      if (suggestion !== undefined) {
        const kebabSuggestion = camelToKebab(suggestion);
        return {
          ok: false,
          error: formatHealError(
            `Unknown flag "--${flag.rawName}" for "${op.id}". Did you mean "--${kebabSuggestion}"?`,
            undefined,
            replaceFlagInArgv(argv, flag.rawName, kebabSuggestion),
          ),
        };
      }
      const validFlags = Object.keys(props).map((p) => `--${camelToKebab(p)}`).join(", ");
      return {
        ok: false,
        error: formatHealError(
          `Unknown flag "--${flag.rawName}" for "${op.id}".`,
          validFlags ? `Valid flags: ${validFlags}` : "This operation accepts no flags.",
          helpCmd,
        ),
      };
    }

    const propSchema = props[matchedProp];
    const coerced = coerceFlagValue(flagValue, propSchema);
    if (!coerced.ok) {
      return { ok: false, error: formatHealError(`Invalid value for "--${camelToKebab(matchedProp)}": ${coerced.message}`, undefined, helpCmd) };
    }
    if (resolveSchemaType(propSchema) === "array" && Array.isArray(payload[matchedProp]) && Array.isArray(coerced.value)) {
      payload[matchedProp] = [...(payload[matchedProp] as unknown[]), ...coerced.value];
    } else {
      payload[matchedProp] = coerced.value;
    }
  }

  return { ok: true, payload };
}
