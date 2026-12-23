/**
 * Flat `Effect.Schema` Cortex Chat tools for the `cortex-lab` progressive-disclosure
 * skill pack:
 * - Safe reads: `list_lab_agents`, `list_skills`, `list_eval_cases`
 * - Approval-gated mutations (`requiresApproval: true`, `riskLevel: "high"`):
 *   `save_lab_agent`, `delete_lab_agent`, `delete_skill`, `set_agent_skill_mode`, `run_eval_case`
 *
 * Reuses existing backend queries/services directly (zero duplicate business logic).
 * Never emits raw secrets, API keys, tokens, headers, or env values.
 */
import { randomUUID } from "node:crypto";
import { Schema } from "effect";
import { defineTool, type DefinedTool } from "@reactive-agents/tools";
import {
  createGatewayAgent,
  deleteGatewayAgent,
  getGatewayAgent,
  getGatewayAgents,
  updateGatewayAgent,
} from "../db/queries.js";
import {
  countCases,
  getCase,
  latestResultsOfSet,
  listCases,
  listSets,
} from "../db/eval-queries.js";
import { evaluateEvalSetGate } from "./eval-gate.js";
import { listFilesystemSkillSummaries } from "./skill-filesystem.js";
import { strategyConflictBodyOf } from "./strategy-conflict-guard.js";
import { isSkillEvolutionMode } from "./agent-skills.js";
import type { CortexResourceName } from "./resource-events.js";
import type { CortexDb } from "../db/toolset-queries.js";

/** Evolution mode accepted by living agent skill mode updates. */
export type SkillEvolutionMode = "auto" | "suggest" | "locked";

/** Dependencies injected into the `cortex-lab` chat tool pack. */
export interface LabChatToolsDeps {
  readonly db: CortexDb;
  readonly stopAgentProcess?: ((agentId: string) => void) | undefined;
  readonly agentRemoved?: ((agentId: string) => void) | undefined;
  readonly setAgentSkillMode?:
    | ((
        agentId: string,
        skillName: string,
        mode: SkillEvolutionMode,
      ) => Promise<
        | { readonly ok: true; readonly agentId: string; readonly name: string; readonly mode: SkillEvolutionMode }
        | { readonly ok: false; readonly error: string }
      >)
    | undefined;
  readonly runEvalCase?:
    | ((
        caseId: string,
        overrides?: {
          readonly provider?: string | undefined;
          readonly model?: string | undefined;
          readonly strategy?: string | undefined;
          readonly maxIterations?: number | undefined;
        },
      ) => Promise<{ readonly ok: true; readonly batchId: string } | { readonly ok: false; readonly error: string }>)
    | undefined;
  readonly onResourceMutated?: ((resource: CortexResourceName, action: string, id?: string) => void) | undefined;
}

const optStr = (description: string) => Schema.optional(Schema.String.annotations({ description }));
const optNum = (description: string) => Schema.optional(Schema.Number.annotations({ description }));

const ListLabAgentsInput = Schema.Struct({
  type: optStr('Optional filter: "ad-hoc" or "gateway".'),
  limit: optNum("Maximum agents to return, clamped to [1, 50] (default 20)."),
});

const SaveLabAgentInput = Schema.Struct({
  agentId: optStr("Optional existing agentId to update. Omit to create a new saved agent."),
  name: Schema.String.annotations({ description: "Display name for the Lab agent (requires user approval)." }),
  type: Schema.optional(
    Schema.Literal("ad-hoc", "gateway").annotations({ description: 'Agent type: "ad-hoc" (default) or "gateway".' }),
  ),
  provider: optStr("Optional LLM provider id (e.g. ollama, anthropic, openai)."),
  model: optStr("Optional model id."),
  strategy: optStr("Optional reasoning strategy."),
  maxIterations: optNum("Optional iteration cap (1–200)."),
  systemPrompt: optStr("Optional system prompt text."),
  schedule: optStr("Optional 5-field cron schedule for gateway agents."),
});

const AgentIdInput = Schema.Struct({
  agentId: Schema.String.annotations({ description: "Saved Lab agent id (requires user approval)." }),
});

const ListSkillsInput = Schema.Struct({
  query: optStr("Optional case-insensitive substring filter against skill name or description."),
  limit: optNum("Maximum items per section, clamped to [1, 50] (default 25)."),
});

const DeleteSkillInput = Schema.Struct({
  id: Schema.String.annotations({ description: "SQLite library skill id to delete (requires user approval)." }),
});

const SetAgentSkillModeInput = Schema.Struct({
  agentId: Schema.String.annotations({ description: "Agent id whose living skill mode to change." }),
  skillName: Schema.String.annotations({ description: "Living skill name." }),
  mode: Schema.Literal("auto", "suggest", "locked").annotations({
    description: 'Evolution mode: "auto", "suggest", or "locked" (requires user approval).',
  }),
});

const ListEvalCasesInput = Schema.Struct({
  setId: optStr("Optional eval set id filter."),
  limit: optNum("Maximum cases per set, clamped to [1, 50] (default 20)."),
});

const RunEvalCaseInput = Schema.Struct({
  caseId: Schema.String.annotations({ description: "Saved eval case id to run (requires user approval)." }),
  provider: optStr("Optional provider override."),
  model: optStr("Optional model override."),
  strategy: optStr("Optional reasoning strategy override."),
  maxIterations: optNum("Optional iteration cap override (1–200)."),
});

const EvalGateInput = Schema.Struct({
  setId: Schema.String.annotations({ description: "Saved eval set id to evaluate with the C4 regression gate." }),
  baselineBatchId: optStr("Optional baseline batch id (defaults to second-latest set run)."),
  candidateBatchId: optStr("Optional candidate batch id (defaults to latest set run)."),
  metric: optStr('Optional metric dimension to gate (default "overall").'),
  maxRegressionPp: optNum("Optional maximum tolerated regression in percentage points (default 5)."),
  maxTokenOverheadPct: optNum("Optional maximum tolerated billed-token overhead percent (default 15)."),
});

const LAB_ENUM_HINTS: Readonly<Record<string, readonly string[]>> = {
  type: ["ad-hoc", "gateway"],
  mode: ["auto", "suggest", "locked"],
};

function withLabHints(tool: DefinedTool): DefinedTool {
  return {
    ...tool,
    definition: {
      ...tool.definition,
      parameters: tool.definition.parameters.map((p) => {
        const enumHint = LAB_ENUM_HINTS[p.name];
        const next = p.type === "array" && !p.items ? { ...p, items: { type: "string" } } : p;
        return enumHint && !next.enum ? { ...next, enum: [...enumHint] } : next;
      }),
    },
  };
}

function clampLimit(raw: number | undefined, fallback: number, max = 50): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(raw)));
}

function safeConfigSummary(rawConfig: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawConfig);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const c = parsed as Record<string, unknown>;
    // Explicit allowlist: never emit apiKey, env, headers, tokens, cookies, or secrets.
    return {
      ...(typeof c.provider === "string" ? { provider: c.provider } : {}),
      ...(typeof c.model === "string" ? { model: c.model } : {}),
      ...(typeof c.strategy === "string" ? { strategy: c.strategy } : {}),
      ...(typeof c.maxIterations === "number" ? { maxIterations: c.maxIterations } : {}),
    };
  } catch {
    return {};
  }
}

/** Build the 8 flat `Effect.Schema` tools for the `cortex-lab` progressive-disclosure skill pack. */
export function makeLabChatTools(deps: LabChatToolsDeps): readonly DefinedTool[] {
  const listLabAgentsTool = withLabHints(
    defineTool({
      name: "list_lab_agents",
      description: "List saved Cortex Lab/gateway agents with compact non-secret config summaries.",
      input: ListLabAgentsInput,
      riskLevel: "low",
      mutatesExternalState: false,
      handler: async (args) => {
        const limit = clampLimit(args.limit, 20);
        const typeFilter = args.type?.trim().toLowerCase();
        const rows = getGatewayAgents(deps.db).filter((r) => {
          const normalizedType = r.agent_type === "ad-hoc" || r.agent_id.startsWith("agent-") ? "ad-hoc" : "gateway";
          return !typeFilter || normalizedType === typeFilter;
        });
        return JSON.stringify({
          totalMatched: rows.length,
          agents: rows.slice(0, limit).map((r) => ({
            agentId: r.agent_id,
            name: r.name,
            type: r.agent_type === "ad-hoc" || r.agent_id.startsWith("agent-") ? "ad-hoc" : "gateway",
            status: r.status,
            ...(r.schedule ? { schedule: r.schedule } : {}),
            config: safeConfigSummary(r.config),
          })),
        });
      },
    }),
  );

  const saveLabAgentTool = withLabHints(
    defineTool({
      name: "save_lab_agent",
      description: "Create or update a saved Cortex Lab agent configuration. Always requires user approval.",
      input: SaveLabAgentInput,
      riskLevel: "high",
      requiresApproval: true,
      mutatesExternalState: true,
      handler: async (args) => {
        const name = args.name.trim();
        if (!name) return "error: name must be non-empty.";
        const config: Record<string, unknown> = {
          ...(args.provider?.trim() ? { provider: args.provider.trim() } : {}),
          ...(args.model?.trim() ? { model: args.model.trim() } : {}),
          ...(args.strategy?.trim() ? { strategy: args.strategy.trim() } : {}),
          ...(args.maxIterations !== undefined && Number.isFinite(args.maxIterations)
            ? { maxIterations: Math.max(1, Math.min(200, Math.floor(args.maxIterations))) }
            : {}),
          ...(args.systemPrompt?.trim() ? { systemPrompt: args.systemPrompt.trim() } : {}),
        };
        const conflict = strategyConflictBodyOf(config);
        if (conflict) return `error: ${conflict.error}`;

        if (args.agentId?.trim()) {
          const existing = getGatewayAgent(deps.db, args.agentId.trim());
          if (!existing) return `error: agent "${args.agentId.trim()}" not found.`;
          let prevConfig: Record<string, unknown> = {};
          try {
            const p: unknown = JSON.parse(existing.config);
            if (typeof p === "object" && p !== null && !Array.isArray(p)) prevConfig = p as Record<string, unknown>;
          } catch {
            prevConfig = {};
          }
          const mergedConfig = { ...prevConfig, ...config };
          updateGatewayAgent(deps.db, existing.agent_id, {
            name,
            config: JSON.stringify(mergedConfig),
            ...(args.type ? { type: args.type } : {}),
            ...(args.schedule !== undefined ? { schedule: args.schedule || null } : {}),
          });
          deps.onResourceMutated?.("lab", "update", existing.agent_id);
          return JSON.stringify({ ok: true, action: "updated", agentId: existing.agent_id, name });
        }

        const type = args.type === "gateway" ? "gateway" : "ad-hoc";
        const prefix = type === "gateway" ? "gateway" : "agent";
        const agentId = `${prefix}-${randomUUID().slice(0, 8)}`;
        createGatewayAgent(deps.db, agentId, name, JSON.stringify(config), args.schedule ?? null, type);
        deps.onResourceMutated?.("lab", "create", agentId);
        return JSON.stringify({ ok: true, action: "created", agentId, name, type });
      },
    }),
  );

  const deleteLabAgentTool = defineTool({
    name: "delete_lab_agent",
    description: "Permanently delete a saved Cortex Lab agent. Always requires user approval.",
    input: AgentIdInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    destructive: true,
    handler: async (args) => {
      const id = args.agentId.trim();
      const row = getGatewayAgent(deps.db, id);
      if (!row) return `error: agent "${id}" not found.`;
      deps.stopAgentProcess?.(id);
      const deleted = deleteGatewayAgent(deps.db, id);
      if (!deleted) return `error: could not delete agent "${id}".`;
      deps.agentRemoved?.(id);
      deps.onResourceMutated?.("lab", "delete", id);
      return JSON.stringify({ deleted: true, agentId: id });
    },
  });

  const listSkillsTool = defineTool({
    name: "list_skills",
    description: "List SQLite library skills and filesystem skill summaries (bounded limit).",
    input: ListSkillsInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const limit = clampLimit(args.limit, 25);
      const q = args.query?.trim().toLowerCase() ?? "";
      const libraryRows = deps.db
        .prepare("SELECT id, name, description, created_at FROM skills ORDER BY created_at DESC LIMIT ?")
        .all(limit * 4) as Array<{ id: number; name: string; description: string | null; created_at: number }>;
      const librarySkills = libraryRows
        .filter((r) => !q || `${r.name} ${r.description ?? ""}`.toLowerCase().includes(q))
        .slice(0, limit)
        .map((r) => ({
          id: String(r.id),
          name: r.name,
          description: r.description ?? "",
          source: "library" as const,
        }));
      const fsSkills = listFilesystemSkillSummaries()
        .filter((s) => !q || `${s.name} ${s.description}`.toLowerCase().includes(q))
        .slice(0, limit)
        .map((s) => ({
          name: s.name,
          description: s.description,
          source: "filesystem" as const,
        }));
      return JSON.stringify({ librarySkills, filesystemSkills: fsSkills });
    },
  });

  const deleteSkillTool = defineTool({
    name: "delete_skill",
    description: "Permanently delete a SQLite library skill by id. Always requires user approval.",
    input: DeleteSkillInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    destructive: true,
    handler: async (args) => {
      const id = args.id.trim();
      const existing = deps.db.prepare("SELECT id FROM skills WHERE id = ?").get(id);
      if (!existing) return `error: skill "${id}" not found.`;
      deps.db.prepare("DELETE FROM skills WHERE id = ?").run(id);
      deps.onResourceMutated?.("skills", "delete", id);
      return JSON.stringify({ deleted: true, id });
    },
  });

  const setAgentSkillModeTool = withLabHints(
    defineTool({
      name: "set_agent_skill_mode",
      description: 'Set a living agent skill evolution mode ("auto", "suggest", or "locked"). Always requires user approval.',
      input: SetAgentSkillModeInput,
      riskLevel: "high",
      requiresApproval: true,
      mutatesExternalState: true,
      handler: async (args) => {
        if (!isSkillEvolutionMode(args.mode)) return `error: invalid mode "${args.mode}".`;
        if (!deps.setAgentSkillMode) return "error: living agent skill management is not wired in this runtime.";
        const res = await deps.setAgentSkillMode(args.agentId.trim(), args.skillName.trim(), args.mode);
        if (!res.ok) return `error: ${res.error}`;
        deps.onResourceMutated?.("skills", "mode", res.agentId);
        return JSON.stringify({
          ok: true,
          agentId: res.agentId,
          skillName: res.name,
          mode: res.mode,
        });
      },
    }),
  );

  const listEvalCasesTool = defineTool({
    name: "list_eval_cases",
    description: "List saved Cortex eval sets and cases with latest verdicts (bounded limit).",
    input: ListEvalCasesInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const limit = clampLimit(args.limit, 20);
      const sets = listSets(deps.db).filter((s) => !args.setId || s.id === args.setId);
      return JSON.stringify({
        sets: sets.map((s) => {
          const latest = latestResultsOfSet(deps.db, s.id);
          const cases = listCases(deps.db, s.id).slice(0, limit).map((c) => {
            const last = latest.get(c.id);
            return {
              id: c.id,
              name: c.name,
              task: c.task.slice(0, 160),
              expectationsCount: c.expectations.length,
              ...(last ? { latestVerdict: last.verdict, latestAt: last.startedAt } : {}),
            };
          });
          return {
            id: s.id,
            name: s.name,
            description: s.description,
            caseCount: countCases(deps.db, s.id),
            cases,
          };
        }),
      });
    },
  });

  const runEvalCaseTool = defineTool({
    name: "run_eval_case",
    description: "Start a graded run for a saved eval case. Always requires user approval.",
    input: RunEvalCaseInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    handler: async (args) => {
      const caseId = args.caseId.trim();
      const evalCase = getCase(deps.db, caseId);
      if (!evalCase) return `error: eval case "${caseId}" not found.`;
      if (!deps.runEvalCase) return "error: eval runner is not wired in this runtime.";
      const res = await deps.runEvalCase(caseId, {
        ...(args.provider?.trim() ? { provider: args.provider.trim() } : {}),
        ...(args.model?.trim() ? { model: args.model.trim() } : {}),
        ...(args.strategy?.trim() ? { strategy: args.strategy.trim() } : {}),
        ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
      });
      if (!res.ok) return `error: ${res.error}`;
      deps.onResourceMutated?.("evals", "run", caseId);
      return JSON.stringify({ ok: true, caseId, batchId: res.batchId });
    },
  });

  const evalGateTool = defineTool({
    name: "eval_gate",
    description:
      "Run the canonical @reactive-agents/eval C4 regression gate on a saved Cortex eval set, returning pass-rate lift, billed-token overhead, BTpS, and gate decision.",
    input: EvalGateInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const outcome = evaluateEvalSetGate(deps.db, args.setId.trim(), {
        ...(args.baselineBatchId?.trim() ? { baselineBatchId: args.baselineBatchId.trim() } : {}),
        ...(args.candidateBatchId?.trim() ? { candidateBatchId: args.candidateBatchId.trim() } : {}),
        ...(args.metric?.trim() ? { metric: args.metric.trim() } : {}),
        ...(args.maxRegressionPp !== undefined ? { maxRegressionPp: args.maxRegressionPp } : {}),
        ...(args.maxTokenOverheadPct !== undefined ? { maxTokenOverheadPct: args.maxTokenOverheadPct } : {}),
      });
      if (!outcome.ok) return `error: ${outcome.error}`;
      return JSON.stringify(outcome.data);
    },
  });

  return [
    listLabAgentsTool,
    saveLabAgentTool,
    deleteLabAgentTool,
    listSkillsTool,
    deleteSkillTool,
    setAgentSkillModeTool,
    listEvalCasesTool,
    runEvalCaseTool,
    evalGateTool,
  ];
}
