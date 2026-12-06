// apps/cortex/ui/src/lib/recorded-call-data.ts
/**
 * What the framework now records per LLM call (2026-12-01 context economy): section sizes,
 * the window, tool-schema wire sizes with bodies on hash change, items the window lost, and
 * the `callId` that joins tool runs and signals to their call. Pure and framework-free.
 *
 * Every field is read defensively (each is optional, unknown shapes are ignored) so traces
 * recorded before these fields keep loading and every consumer falls back to its heuristic.
 *
 * The readers MIRROR `@reactive-agents/trace` (`apportionSectionTokens`,
 * `resolveToolSchemaBodies`, `exchangePurpose`, `cachedInputTokens`) instead of importing
 * them, to keep the browser bundle free of the trace package's runtime; `recorded-call-data.test.ts`
 * pins each mirror to the framework function on shared fixtures.
 */

/** Where a section's token figure came from (core `TokenCountSource`). */
export type RecordedTokenSource = "provider" | "tokenizer" | "estimate";

/** One recorded request section (core `ContextSectionSize`). `section` stays a string: unknown kinds map to "other". */
export interface RecordedSectionSize {
  readonly section: string;
  readonly chars: number;
  readonly tokens: number;
  readonly tokenSource: RecordedTokenSource;
  readonly items?: number | undefined;
}

/** What happened to an item of context before a call (core `ContextItemChangeKind`). */
export type RecordedChangeKind = "dropped" | "compacted" | "compressed" | "spilled";

/** One item the window lost or shrank before a call (core `ContextItemChange`). */
export interface RecordedContextChange {
  readonly change: RecordedChangeKind;
  readonly section: string;
  readonly ref?: string | undefined;
  readonly tool?: string | undefined;
  readonly charsBefore?: number | undefined;
  readonly charsAfter?: number | undefined;
}

/** The window as resolved for the call, with where the number came from. */
export interface RecordedWindow {
  readonly tokens: number;
  /** Mirrors core `ContextWindowSize["source"]`; `estimated` = the framework's fallback guess (ui-core does not use it as the window). */
  readonly source: "provider" | "capability" | "declared" | "estimated";
}

/** One tool schema as shipped, with its recorded wire size and (when resolvable) its full body. */
export interface RecordedToolSchema {
  readonly name: string;
  readonly wireChars: number;
  readonly tokens?: number | undefined;
  /** The wire schema body, resolved across calls; `undefined` when never recorded. */
  readonly schema?: unknown;
  readonly hasBody: boolean;
}

/** The tool schemas one call shipped. */
export interface RecordedToolSchemas {
  readonly hash: string;
  readonly tools: readonly RecordedToolSchema[];
  /** `true` when the previous call that recorded a manifest had a different hash; `undefined` for the first one. */
  readonly changedSinceLast?: boolean | undefined;
  /** Sum of `wireChars`. */
  readonly totalChars: number;
}

/** Everything recorded for one call that older traces lack. */
export interface RecordedCallData {
  /** Join key of `llmCallId` on tool runs and rendered signals. */
  readonly callId?: string | undefined;
  readonly sections?: readonly RecordedSectionSize[] | undefined;
  readonly changes?: readonly RecordedContextChange[] | undefined;
  readonly window?: RecordedWindow | undefined;
  readonly toolSchemas?: RecordedToolSchemas | undefined;
}

type Loose = Record<string, unknown>;
const isRec = (v: unknown): v is Loose => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const TOKEN_SOURCES: ReadonlySet<string> = new Set(["provider", "tokenizer", "estimate"]);
const CHANGE_KINDS: ReadonlySet<string> = new Set(["dropped", "compacted", "compressed", "spilled"]);
const WINDOW_SOURCES: ReadonlySet<string> = new Set(["provider", "capability", "declared", "estimated"]);

function readSections(raw: unknown): RecordedSectionSize[] | undefined {
  if (!isRec(raw) || !Array.isArray(raw.sections)) return undefined;
  const out = raw.sections.flatMap((s): RecordedSectionSize[] =>
    isRec(s) && typeof s.section === "string" && isNum(s.chars) && isNum(s.tokens) && typeof s.tokenSource === "string" && TOKEN_SOURCES.has(s.tokenSource)
      ? [{ section: s.section, chars: s.chars, tokens: s.tokens, tokenSource: s.tokenSource as RecordedTokenSource, items: isNum(s.items) ? s.items : undefined }]
      : [],
  );
  return out;
}

function readChanges(raw: unknown): RecordedContextChange[] | undefined {
  if (!isRec(raw) || !Array.isArray(raw.changes)) return undefined;
  const out = raw.changes.flatMap((c): RecordedContextChange[] =>
    isRec(c) && typeof c.change === "string" && CHANGE_KINDS.has(c.change) && typeof c.section === "string"
      ? [{
          change: c.change as RecordedChangeKind,
          section: c.section,
          ref: typeof c.ref === "string" ? c.ref : undefined,
          tool: typeof c.tool === "string" ? c.tool : undefined,
          charsBefore: isNum(c.charsBefore) ? c.charsBefore : undefined,
          charsAfter: isNum(c.charsAfter) ? c.charsAfter : undefined,
        }]
      : [],
  );
  return out.length > 0 ? out : undefined;
}

function readWindow(raw: unknown): RecordedWindow | undefined {
  return isRec(raw) && isNum(raw.tokens) && raw.tokens > 0 && typeof raw.source === "string" && WINDOW_SOURCES.has(raw.source)
    ? { tokens: raw.tokens, source: raw.source as RecordedWindow["source"] }
    : undefined;
}

interface RawManifest {
  readonly hash: string;
  readonly tools: readonly { name: string; wireChars: number; tokens?: number | undefined }[];
  readonly bodies?: readonly { name: string; schema: unknown }[] | undefined;
}

function readManifest(raw: unknown): RawManifest | undefined {
  if (!isRec(raw) || typeof raw.hash !== "string" || !Array.isArray(raw.tools)) return undefined;
  const tools = raw.tools.flatMap((t): { name: string; wireChars: number; tokens?: number | undefined }[] =>
    isRec(t) && typeof t.name === "string" && isNum(t.wireChars) ? [{ name: t.name, wireChars: t.wireChars, tokens: isNum(t.tokens) ? t.tokens : undefined }] : [],
  );
  const bodies = Array.isArray(raw.bodies)
    ? raw.bodies.flatMap((b): { name: string; schema: unknown }[] => (isRec(b) && typeof b.name === "string" ? [{ name: b.name, schema: b.schema }] : []))
    : undefined;
  return { hash: raw.hash, tools, bodies };
}

/**
 * Read the recorded fields off ordered `llm-exchange` events and resolve the tool-schema
 * bodies across calls: a call without bodies inherits the latest earlier body set with the
 * same hash. Returns one entry per input, in order; `undefined` where nothing was recorded.
 */
export function readRecordedCallData(exchanges: readonly unknown[]): (RecordedCallData | undefined)[] {
  const lastBodies = new Map<string, readonly { name: string; schema: unknown }[]>();
  let prevHash: string | undefined;
  return exchanges.map((x): RecordedCallData | undefined => {
    const e = isRec(x) ? x : {};
    const manifest = readManifest(e.toolSchemas);
    let toolSchemas: RecordedToolSchemas | undefined;
    if (manifest) {
      if (manifest.bodies) lastBodies.set(manifest.hash, manifest.bodies);
      const bodies = manifest.bodies ?? lastBodies.get(manifest.hash);
      toolSchemas = {
        hash: manifest.hash,
        tools: manifest.tools.map((t): RecordedToolSchema => {
          const body = bodies?.find((b) => b.name === t.name);
          return { name: t.name, wireChars: t.wireChars, tokens: t.tokens, schema: body?.schema, hasBody: body !== undefined };
        }),
        changedSinceLast: prevHash === undefined ? undefined : prevHash !== manifest.hash,
        totalChars: manifest.tools.reduce((n, t) => n + t.wireChars, 0),
      };
      prevHash = manifest.hash;
    }
    const data: RecordedCallData = {
      callId: typeof e.callId === "string" ? e.callId : undefined,
      sections: readSections(e.context),
      changes: readChanges(e.context),
      window: readWindow(e.contextWindow),
      toolSchemas,
    };
    return data.callId === undefined && !data.sections && !data.changes && !data.window && !data.toolSchemas ? undefined : data;
  });
}

// ── purpose ─────────────────────────────────────────────────────────────────

/** Purposes (core `LlmCallPurpose`) that are harness plumbing rather than the agent's own reasoning. */
const AUX_PURPOSES: ReadonlySet<string> = new Set(["classify", "extract", "verify"]);
const MAIN_PURPOSES: ReadonlySet<string> = new Set(["think", "plan", "synthesize"]);

/**
 * Lane from the recorded `purpose`: `main`, `aux`, or `undefined` when the call recorded none
 * (or one this build does not know), so the caller falls back to prompt sniffing.
 */
export function laneFromPurpose(purpose: unknown): "main" | "aux" | undefined {
  if (typeof purpose !== "string") return undefined;
  if (AUX_PURPOSES.has(purpose)) return "aux";
  if (MAIN_PURPOSES.has(purpose)) return "main";
  return undefined;
}

// ── sections: kind -> slice ─────────────────────────────────────────────────

/** The one place a recorded section kind maps to a Context-tab slice. Unknown kinds map to `other`, never dropped. */
export const SECTION_KIND_TO_SLICE: Readonly<Record<string, "system" | "guidance" | "skills" | "memory" | "tools" | "history" | "toolResults" | "other">> = {
  persona: "system",
  environment: "system",
  goal: "system",
  "standing-frame": "system",
  skills: "skills",
  memory: "memory",
  "tool-index": "tools",
  guidance: "guidance",
  task: "history",
  history: "history",
  "tool-results": "toolResults",
  scratchpad: "other",
  other: "other",
};

/** A slice of the apportioned window. `tool-schemas` is the shipped tool schemas, not a request section. */
export interface ApportionedSlice {
  readonly slice: "system" | "guidance" | "skills" | "memory" | "tools" | "history" | "toolResults" | "other";
  readonly tokens: number;
  /** `recorded`: anchored to the provider's input count or counted by a tokenizer. `estimated`: only a chars-based estimate. */
  readonly source: "recorded" | "estimated";
}

/**
 * Split a call's recorded parts into slices. With a provider `tokensIn`, parts are scaled
 * so the slices sum to it (the framework's `apportionSectionTokens` semantics); without one
 * the recorded token sizes are used as-is. Returns `undefined` when the call has neither
 * sections nor schemas to attribute.
 */
export function apportionRecorded(recorded: RecordedCallData | undefined, tokensIn: number | undefined): ApportionedSlice[] | undefined {
  if (!recorded?.sections) return undefined;
  const parts: { slice: ApportionedSlice["slice"]; weight: number; estimate: boolean }[] = recorded.sections.map((s) => ({
    slice: SECTION_KIND_TO_SLICE[s.section] ?? "other",
    weight: s.tokens,
    estimate: s.tokenSource === "estimate",
  }));
  const schemas = recorded.toolSchemas;
  if (schemas && schemas.tools.length > 0) {
    parts.push({ slice: "tools", weight: schemas.tools.reduce((n, t) => n + (t.tokens ?? t.wireChars / 4), 0), estimate: schemas.tools.some((t) => t.tokens === undefined) });
  }
  const sum = parts.reduce((n, p) => n + p.weight, 0);
  if (sum <= 0) return undefined;
  const anchored = typeof tokensIn === "number" && tokensIn > 0;
  const bySlice = new Map<ApportionedSlice["slice"], { tokens: number; estimate: boolean }>();
  for (const p of parts) {
    const tokens = anchored ? Math.round((p.weight / sum) * tokensIn) : p.weight;
    const at = bySlice.get(p.slice);
    bySlice.set(p.slice, { tokens: (at?.tokens ?? 0) + tokens, estimate: (at?.estimate ?? false) || p.estimate });
  }
  return [...bySlice].map(([slice, v]): ApportionedSlice => ({ slice, tokens: v.tokens, source: anchored || !v.estimate ? "recorded" : "estimated" }));
}

// ── changes timeline ────────────────────────────────────────────────────────

/** The changes before one call, for the "Context changes" list. */
export interface ContextChangeGroup {
  readonly callId: number;
  readonly iteration: number;
  readonly position: number;
  readonly changes: readonly RecordedContextChange[];
  /** Chars that left the window across the changes that measured both sides. */
  readonly charsFreed: number;
}

/** Calls (in order) that recorded changes, as groups; empty for traces without them. */
export function contextChangeTimeline(calls: readonly { readonly id: number; readonly iteration: number; readonly position: number; readonly recorded?: RecordedCallData | undefined }[]): ContextChangeGroup[] {
  return calls.flatMap((c): ContextChangeGroup[] => {
    const changes = c.recorded?.changes;
    if (!changes || changes.length === 0) return [];
    const charsFreed = changes.reduce((n, x) => n + (x.charsBefore !== undefined && x.charsAfter !== undefined ? Math.max(0, x.charsBefore - x.charsAfter) : 0), 0);
    return [{ callId: c.id, iteration: c.iteration, position: c.position, changes, charsFreed }];
  });
}
