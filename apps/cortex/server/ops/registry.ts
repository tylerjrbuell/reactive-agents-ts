/**
 * Single typed `CortexOp` control-plane registry (`apps/cortex/server/ops/registry.ts`).
 *
 * All Cortex control-plane capabilities are registered once here with Effect Schemas,
 * ToolEffect-aligned `effect` classifications (`"read" | "write" | "destructive"`),
 * plain-prose summaries (brace-free for local model templates), and pure Effect handlers.
 *
 * External MCP, HTTP (`/api/ops/:id` in Wave 2.2), `rax cortex` CLI, and in-chat tools
 * project directly from this registry.
 */
import type { Tool } from "@modelcontextprotocol/server";
import { JSONSchema } from "effect";
import type { CortexMcpScope } from "../types.js";
import { AUTONOMIC_OPS } from "./autonomic-ops.js";
import { FLEET_OPS } from "./fleet-ops.js";
import { INBOX_OPS } from "./inbox-ops.js";
import { LAB_EVAL_OPS } from "./lab-eval-ops.js";
import { REFLEX_OPS } from "./reflex-ops.js";
import { RUNS_OPS } from "./runs-ops.js";
import { SETTINGS_OPS } from "./settings-ops.js";
import { TRUST_OPS } from "./trust-ops.js";
import {
  CORTEX_OP_NOUNS,
  CortexOpError,
  type AnyCortexOp,
  type CortexOp,
  type CortexOpDeps,
  type CortexOpEffect,
  type CortexOpNoun,
} from "./types.js";
import { WORKSPACE_OPS } from "./workspace-ops.js";

export {
  CORTEX_OP_NOUNS,
  CortexOpError,
  type AnyCortexOp,
  type CortexOp,
  type CortexOpDeps,
  type CortexOpEffect,
  type CortexOpNoun,
};

/**
 * Canonical order of legacy External MCP tool names so `tools/list` preserves
 * exact backward-compatible ordering across read and write scopes.
 */
const MCP_TOOL_ORDER: readonly string[] = [
  "cortex_list_bots",
  "cortex_get_bot",
  "cortex_list_triggers",
  "cortex_get_trigger",
  "cortex_list_trigger_firings",
  "cortex_list_runs",
  "cortex_get_run",
  "cortex_get_run_assessment",
  "cortex_list_inbox",
  "cortex_get_inbox_work_item",
  "cortex_get_settings",
  "cortex_validate_automation_readiness",
  "cortex_create_bot",
  "cortex_update_bot",
  "cortex_scaffold_automation_bot",
  "cortex_create_trigger",
  "cortex_update_trigger",
  "cortex_toggle_trigger",
  "cortex_start_run",
  "cortex_stop_run",
  "cortex_answer_inbox_gate",
  "cortex_update_settings",
];

const MCP_ORDER_INDEX = new Map<string, number>(
  MCP_TOOL_ORDER.map((name, idx) => [name, idx]),
);

/** All registered Cortex control-plane operations. */
export const CORTEX_OPS: readonly AnyCortexOp[] = [
  ...AUTONOMIC_OPS,
  ...REFLEX_OPS,
  ...RUNS_OPS,
  ...INBOX_OPS,
  ...FLEET_OPS,
  ...WORKSPACE_OPS,
  ...LAB_EVAL_OPS,
  ...SETTINGS_OPS,
  ...TRUST_OPS,
];

const OPS_BY_ID = new Map<string, AnyCortexOp>(CORTEX_OPS.map((op) => [op.id, op]));

const OPS_BY_MCP_NAME = new Map<string, AnyCortexOp>(
  CORTEX_OPS.filter((op): op is AnyCortexOp & { readonly mcpName: string } => op.mcpName !== undefined).map(
    (op) => [op.mcpName, op],
  ),
);

/** Look up a `CortexOp` by its canonical `${Noun}.${Verb}` ID. */
export function getCortexOp(id: string): AnyCortexOp | undefined {
  return OPS_BY_ID.get(id);
}

/** Look up an MCP-exposed `CortexOp` by its legacy `cortex_*` MCP tool name. */
export function getCortexOpByMcpName(mcpName: string): AnyCortexOp | undefined {
  return OPS_BY_MCP_NAME.get(mcpName);
}

/** Optional filter criteria for {@link listCortexOps}. */
export interface ListCortexOpsFilter {
  readonly noun?: CortexOpNoun;
  readonly effect?: CortexOpEffect;
  readonly mcpOnly?: boolean;
  readonly offerableOnly?: boolean;
}

/** List registered `CortexOp`s with optional filtering by noun, effect, MCP exposure, or offerability. */
export function listCortexOps(filter?: ListCortexOpsFilter): readonly AnyCortexOp[] {
  if (!filter) return CORTEX_OPS;
  return CORTEX_OPS.filter((op) => {
    if (filter.noun !== undefined && op.id.split(".")[0] !== filter.noun) return false;
    if (filter.effect !== undefined && op.effect !== filter.effect) return false;
    if (filter.mcpOnly === true && op.mcpName === undefined) return false;
    if (filter.offerableOnly === true && op.offerable !== true) return false;
    return true;
  });
}

/**
 * Filter a list of `CortexOp`s by External MCP scopes:
 * - `"read"` allows `effect === "read"`.
 * - `"write"` additionally allows `effect === "write"` and `"destructive"` (retaining `"read"`).
 */
export function filterOpsByScope(
  ops: readonly AnyCortexOp[],
  scopes: readonly CortexMcpScope[] = ["read"],
): readonly AnyCortexOp[] {
  const writeEnabled = scopes.includes("write");
  if (writeEnabled) return [...ops];
  return ops.filter((op) => op.effect === "read");
}

/**
 * Project a `CortexOp`'s Effect `input` Schema into a clean JSON Schema object
 * suitable for MCP `Tool["inputSchema"]`, HTTP docs, CLI, and in-chat tool projections.
 */
export function projectOpToJsonSchema(op: AnyCortexOp): Tool["inputSchema"] {
  const raw = JSONSchema.make(op.input) as {
    readonly properties?: NonNullable<Tool["inputSchema"]["properties"]>;
    readonly required?: readonly string[];
  };
  const properties = raw.properties ?? {};
  const required =
    Array.isArray(raw.required) && raw.required.length > 0 ? [...raw.required] : undefined;
  return {
    type: "object",
    properties,
    ...(required ? { required } : {}),
  };
}

/**
 * Project all MCP-exposed `CortexOp`s allowed by `scopes` into MCP `Tool` definitions,
 * preserving exact legacy `cortex_*` names and deterministic ordering.
 */
export function projectOpsToMcpTools(
  scopes: readonly CortexMcpScope[] = ["read"],
): Tool[] {
  const mcpOps = filterOpsByScope(listCortexOps({ mcpOnly: true }), scopes);
  const sorted = [...mcpOps].sort((a, b) => {
    const ia = MCP_ORDER_INDEX.get(a.mcpName ?? "") ?? Number.MAX_SAFE_INTEGER;
    const ib = MCP_ORDER_INDEX.get(b.mcpName ?? "") ?? Number.MAX_SAFE_INTEGER;
    return ia - ib;
  });

  return sorted.map((op) => ({
    name: op.mcpName!,
    ...(op.mcpTitle !== undefined ? { title: op.mcpTitle } : {}),
    description: op.summary,
    inputSchema: projectOpToJsonSchema(op),
  }));
}
