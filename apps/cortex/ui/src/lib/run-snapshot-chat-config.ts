/**
 * "Continue in chat" from a run's config snapshot.
 *
 * The harness stamps `config.snapshot` on the run-started event (`AgentStarted`) it sends
 * to Cortex: the builder as the framework's own `AgentConfig` JSON, secrets replaced by
 * `[redacted:NAME]`. Over 64 KB the largest top-level fields are dropped and
 * `config.snapshotTruncated` is set. Runs that predate it, and sub-agent runs, carry none.
 *
 * The mapping from `AgentConfig` to Cortex fields already exists on the server (the agent
 * file import, `agentConfigToCortexFields`: it also attaches saved MCP servers by name), and
 * the browser cannot import the runtime. So this module sends the snapshot through
 * `POST /api/agent-config/import`, loads the result into the builder config, and builds the
 * chat body with `cortexRunsPostBody`, the same hops a Lab import takes.
 *
 * Two safeguards live here:
 * - No redaction marker reaches the chat. Every string holding `[redacted:` is removed from
 *   the snapshot before it is sent. A server's secrets stay in Cortex's own MCP store.
 * - Defaults do not pose as inherited values. The builder fills every field with a default,
 *   so a reported field (model, iterations, strategy, tools, memory, persona, prompt,
 *   guardrails, MCP, workspace) is kept only when the snapshot set it; otherwise it falls
 *   back to the chat default and is listed as defaulted.
 */
import { importAgentFile } from "./agent-export.js";
import { builderConfigFromImport, type BuilderAgentConfig } from "./lab-builder.js";
import { chatDefaultConfig } from "./chat-defaults.js";
import { cortexRunsPostBody } from "./cortex-runs-post-body.js";
import type { ChatConfigFallback } from "./run-chat-config.js";

type Obj = Readonly<Record<string, unknown>>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** A run's config snapshot and whether it was trimmed to fit the size cap. */
export interface RunConfigSnapshot {
  readonly snapshot: Obj;
  readonly truncated: boolean;
}

/** The snapshot on the run's first `AgentStarted` event, when the run recorded one. */
export function runConfigSnapshotOf(events: readonly { readonly type: string; readonly payload?: unknown }[]): RunConfigSnapshot | undefined {
  for (const e of events) {
    if (e.type !== "AgentStarted") continue;
    const config = isObj(e.payload) && isObj(e.payload.config) ? e.payload.config : undefined;
    const snapshot = config && isObj(config.snapshot) ? config.snapshot : undefined;
    return snapshot ? { snapshot, truncated: config?.snapshotTruncated === true } : undefined;
  }
  return undefined;
}

const MARKER = "[redacted:";

/** Whether any string inside `value` holds a redaction marker. */
export function hasRedactionMarker(value: unknown): boolean {
  if (typeof value === "string") return value.includes(MARKER);
  if (Array.isArray(value)) return value.some(hasRedactionMarker);
  if (isObj(value)) return Object.values(value).some(hasRedactionMarker);
  return false;
}

/** `value` with every string that holds a redaction marker removed (object keys and array items). */
export function stripRedactionMarkers(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((v) => !(typeof v === "string" && v.includes(MARKER))).map(stripRedactionMarkers);
  if (isObj(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string" && v.includes(MARKER)) continue;
      out[k] = stripRedactionMarkers(v);
    }
    return out;
  }
  return value;
}

/** What the chat inherits from a snapshot: the body fields and the honest account of the rest. */
export interface SnapshotChatConfig {
  /** Chat body fields (no prompt, no agent name). */
  readonly config: Record<string, unknown>;
  /**
   * Capability-widening groups of the run (terminal, workspace roots, MCP servers, system prompt, advanced
   * config), held back: a run Cortex did not start grants them only after the user confirms.
   */
  readonly withheld: readonly WithheldGroup[];
  readonly inherited: readonly string[];
  readonly defaulted: readonly ChatConfigFallback[];
}

/** A reported field: where the snapshot sets it and which chat body keys it owns. */
interface Group {
  readonly label: string;
  readonly present: (s: Obj) => boolean;
  readonly keys: readonly string[];
}

const nested = (s: Obj, a: string, b: string): unknown => (isObj(s[a]) ? (s[a] as Obj)[b] : undefined);
const has = (v: unknown): boolean => v !== undefined && v !== null && v !== "";

const GROUPS: readonly Group[] = [
  { label: "provider", present: (s) => has(s.provider), keys: ["provider"] },
  { label: "model", present: (s) => has(s.provider) && has(s.model), keys: ["model"] },
  { label: "iterations", present: (s) => has(nested(s, "execution", "maxIterations")) || has(nested(s, "reasoning", "maxIterations")), keys: ["maxIterations"] },
  { label: "strategy", present: (s) => has(nested(s, "reasoning", "defaultStrategy")), keys: ["strategy"] },
  {
    label: "tools",
    present: (s) => isObj(s.tools) && ["allowedTools", "builtins", "terminal", "focusedTools"].some((k) => has((s.tools as Obj)[k])),
    keys: ["tools", "additionalToolNames", "terminalTools", "terminalShellAdditionalCommands", "terminalShellAllowedCommands", "terminalShellOptions"],
  },
  { label: "memory", present: (s) => isObj(s.memory), keys: ["memory"] },
  { label: "persona", present: (s) => isObj(s.persona), keys: ["persona"] },
  { label: "prompt", present: (s) => has(s.systemPrompt), keys: ["systemPrompt"] },
  { label: "guardrails", present: (s) => isObj(s.guardrails), keys: ["guardrails"] },
  { label: "MCP", present: (s) => Array.isArray(s.mcpServers) && s.mcpServers.length > 0, keys: ["mcpServerIds"] },
  { label: "workspace", present: (s) => has(nested(s, "tools", "workspace")), keys: ["workspace", "additionalRoots"] },
];

/** Body keys the chat never takes from a run (the task is seeded as a turn instead). */
const DROP_KEYS: ReadonlySet<string> = new Set(["prompt", "agentName", "variables", "variableValues"]);

/** The parts of the server import this module reads. */
export interface SnapshotImport {
  readonly format: "agent-spec" | "agent-config" | "cortex-lab";
  readonly fields: Record<string, unknown>;
  readonly unmatchedMcpServers: readonly string[];
}

/**
 * Pure: build the chat config from a snapshot and its server import.
 *
 * @param snapshot - The run's snapshot (as recorded, markers included).
 * @param imported - The server's import of the marker-free snapshot.
 */
export function chatConfigFromImportedSnapshot(snapshot: RunConfigSnapshot, imported: SnapshotImport): SnapshotChatConfig {
  const base = chatDefaultConfig() as BuilderAgentConfig;
  const cfg = builderConfigFromImport(base, imported);
  const { prompt: _p, ...body } = cortexRunsPostBody("", cfg);
  const s = snapshot.snapshot;
  const mcpIds = Array.isArray(body.mcpServerIds) ? body.mcpServerIds.length : 0;

  const inherited: string[] = [];
  const defaulted: ChatConfigFallback[] = [];
  const absent = snapshot.truncated ? "the run's config snapshot was trimmed to its size cap" : "the run did not record it";
  for (const g of GROUPS) {
    if (g.label === "MCP") {
      if (mcpIds > 0) inherited.push("MCP");
      if (imported.unmatchedMcpServers.length > 0) defaulted.push({ field: "MCP", reason: `not saved in Cortex: ${imported.unmatchedMcpServers.join(", ")}` });
      else if (!g.present(s)) defaulted.push({ field: "MCP", reason: absent });
      if (hasRedactionMarker(s.mcpServers)) defaulted.push({ field: "MCP secrets", reason: "the run recorded none; a saved server uses its own credentials" });
      continue;
    }
    if (g.present(s)) inherited.push(g.label);
    else defaulted.push({ field: g.label, reason: absent });
  }
  const config: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (DROP_KEYS.has(k) || v === undefined) continue;
    const group = GROUPS.find((g) => g.keys.includes(k));
    // A reported field the snapshot lacks falls back to the chat default; every other key is
    // what the server's file mapping says the agent has (it writes "off" for a missing switch).
    if (!group || group.present(s)) config[k] = v;
  }
  // The marker never reaches the chat, even through a field this module does not know about.
  const clean = stripRedactionMarkers(config) as Record<string, unknown>;
  const { safe, withheld } = splitWithheld(clean);
  return { config: safe, withheld, inherited, defaulted };
}

/** A capability-widening group of an external run's snapshot, held back until the user confirms. */
export interface WithheldGroup {
  readonly label: string;
  /** The chat body fields of the group, ready to merge into the create body on confirmation. */
  readonly config: Readonly<Record<string, unknown>>;
}

/**
 * The groups an external run may not grant a chat unasked. The server enforces the same list
 * (`server/api/chat-external-run-guard.ts`, which wins: a body that skips this module is still stripped).
 */
const WITHHELD_GROUPS: readonly { readonly label: string; readonly keys: readonly string[] }[] = [
  { label: "terminal", keys: ["terminalTools", "terminalShellAdditionalCommands", "terminalShellAllowedCommands", "terminalShellOptions"] },
  { label: "workspace", keys: ["workspace", "additionalRoots"] },
  { label: "MCP servers", keys: ["mcpServerIds"] },
  { label: "system prompt", keys: ["systemPrompt"] },
  { label: "advanced config", keys: ["rawConfig", "agentTools", "dynamicSubAgents"] },
];

/** Mirror of the server's `EXTERNAL_RUN_SAFE_CONFIG_KEYS`: the only snapshot keys an external run carries unconfirmed. */
const SAFE_SNAPSHOT_KEYS: readonly string[] = ["provider", "model", "maxIterations", "strategy"];

const isSet = (v: unknown): boolean => {
  if (v === undefined || v === null || v === false || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isObj(v)) return Object.keys(v).length > 0;
  return true;
};

/** Move the capability-widening groups out of `config`; a group the snapshot did not set is not listed. */
export function splitWithheld(config: Readonly<Record<string, unknown>>): { safe: Record<string, unknown>; withheld: readonly WithheldGroup[] } {
  const safe: Record<string, unknown> = { ...config };
  const withheld: WithheldGroup[] = [];
  for (const g of WITHHELD_GROUPS) {
    const held: Record<string, unknown> = {};
    for (const k of g.keys) {
      if (isSet(safe[k])) held[k] = safe[k];
      delete safe[k];
    }
    if (Object.keys(held).length > 0) withheld.push({ label: g.label, config: held });
  }
  // Allowlist, as on the server: every other key is held for consent, whatever its value.
  const other: Record<string, unknown> = {};
  for (const k of Object.keys(safe)) {
    if (SAFE_SNAPSHOT_KEYS.includes(k)) continue;
    if (safe[k] !== undefined && safe[k] !== null) other[k] = safe[k];
    delete safe[k];
  }
  if (Object.keys(other).length > 0) withheld.push({ label: "other settings", config: other });
  return { safe, withheld };
}

/**
 * Read a run's snapshot into a chat config. Resolves `undefined` when the server cannot read
 * it (no provider in a trimmed snapshot, a network error), so the caller falls back to the
 * run-started summary.
 *
 * @param snapshot - From {@link runConfigSnapshotOf}.
 * @param fetchImpl - Injectable for tests.
 */
export async function loadSnapshotChatConfig(
  snapshot: RunConfigSnapshot,
  fetchImpl?: Parameters<typeof importAgentFile>[1],
): Promise<SnapshotChatConfig | undefined> {
  const clean = stripRedactionMarkers(snapshot.snapshot) as Record<string, unknown>;
  // `name` is required by the AgentConfig reader; a snapshot always has one, a trimmed one may not.
  const text = JSON.stringify({ name: "run", ...clean });
  const read = await importAgentFile(text, fetchImpl).catch(() => undefined);
  if (!read?.ok) return undefined;
  return chatConfigFromImportedSnapshot(snapshot, read.value);
}
