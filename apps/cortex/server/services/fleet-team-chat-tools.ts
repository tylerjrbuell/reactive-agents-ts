/**
 * Cortex Chat parity tools for Fleet Teamwork & Orchestrator routing
 * (Issue #470, Slice B-2).
 *
 * Calls the exact same `services/fleet-team.ts` functions as the UI (`Team & Routing` tab).
 * `update_bot_team` sets `requiresApproval: true` and `riskLevel: "high"` so widening role,
 * adding peers, or allocating delegation budgets always passes through Cortex's native
 * approval gate.
 */
import { Schema } from "effect";
import { defineTool, type DefinedTool } from "@reactive-agents/tools";
import {
  getBotTeam,
  listFleetBots,
  updateBotTeam,
  type FleetTeamDb,
} from "./fleet-team.js";

/** Tool names registered for fleet team chat parity. */
export const FLEET_TEAM_CHAT_TOOL_NAMES = [
  "list_fleet_bots",
  "get_bot_team",
  "update_bot_team",
] as const;

/** Dependencies for {@link makeFleetTeamChatTools}. */
export interface FleetTeamChatToolsDeps {
  readonly db: FleetTeamDb;
  readonly onMutated?: ((event: { readonly action: "update"; readonly id: string }) => void) | undefined;
}

const EmptyInput = Schema.Struct({});

const GetBotTeamInput = Schema.Struct({
  botId: Schema.String.annotations({ description: "Bot id to inspect team role and peer contracts." }),
});

const UpdateBotTeamInput = Schema.Struct({
  botId: Schema.String.annotations({ description: "Bot id to update." }),
  role: Schema.optional(
    Schema.Literal("specialist", "orchestrator").annotations({
      description: 'Fleet role: "specialist" or "orchestrator".',
    }),
  ),
  pattern: Schema.optional(
    Schema.Literal("router", "fanout-synthesis", "maker-checker").annotations({
      description: 'Teamwork pattern: "router", "fanout-synthesis", or "maker-checker".',
    }),
  ),
  maxParallelLegs: Schema.optional(
    Schema.Number.annotations({ description: "Maximum concurrent peer legs (1-8)." }),
  ),
  peersJson: Schema.optional(
    Schema.String.annotations({
      description:
        "JSON array of peer contracts: [{ peerBotId, allowedVerbs, maxCostUsd?, maxTokens?, maxIterations?, toolPosture?, requireApproval? }].",
    }),
  ),
});

function parsePeersJson(
  raw: string | undefined,
): { readonly ok: true; readonly value: unknown[] | undefined } | { readonly ok: false; readonly error: string } {
  if (raw === undefined || raw.trim() === "") return { ok: true, value: undefined };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return { ok: false, error: "error: peersJson must be a JSON array of peer contracts." };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    const message =
      typeof err === "object" && err !== null && "message" in err
        ? String((err as { readonly message?: unknown }).message)
        : String(err);
    return { ok: false, error: `error: invalid JSON in peersJson: ${message}` };
  }
}

/** Build the 3 flat `Effect.Schema` chat parity tools for fleet teamwork. */
export function makeFleetTeamChatTools(deps: FleetTeamChatToolsDeps): readonly DefinedTool[] {
  const { db, onMutated } = deps;

  const listFleetBotsTool = defineTool({
    name: "list_fleet_bots",
    description: "List all configured Bots in the Cortex fleet with role, tool posture, model/tier, and team peer count.",
    input: EmptyInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async () => JSON.stringify({ bots: listFleetBots(db) }),
  });

  const getBotTeamTool = defineTool({
    name: "get_bot_team",
    description: "Read a Bot's fleet role (specialist/orchestrator), parent posture, teamwork pattern, and peer delegation contracts.",
    input: GetBotTeamInput,
    riskLevel: "low",
    mutatesExternalState: false,
    handler: async (args) => {
      const res = getBotTeam(db, args.botId);
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      return JSON.stringify({
        botId: res.botId,
        role: res.role,
        parentPosture: res.parentPosture,
        teamConfig: res.teamConfig,
      });
    },
  });

  const updateBotTeamTool = defineTool({
    name: "update_bot_team",
    description:
      "Update a Bot's fleet role (specialist/orchestrator), teamwork pattern, and peer delegation contracts (enforcing monotonic child <= parent posture narrowing). Requires user approval.",
    input: UpdateBotTeamInput,
    riskLevel: "high",
    requiresApproval: true,
    mutatesExternalState: true,
    handler: async (args) => {
      const peersParsed = parsePeersJson(args.peersJson);
      if (!peersParsed.ok) return peersParsed.error;

      const existing = getBotTeam(db, args.botId);
      if (!existing.ok) return `error: [${existing.code}] ${existing.error}`;

      const hasTeamFields =
        args.pattern !== undefined ||
        args.maxParallelLegs !== undefined ||
        peersParsed.value !== undefined;

      const teamConfig = hasTeamFields
        ? {
            pattern: args.pattern ?? existing.teamConfig?.pattern ?? "router",
            peers: peersParsed.value ?? existing.teamConfig?.peers ?? [],
            ...(args.maxParallelLegs !== undefined
              ? { maxParallelLegs: args.maxParallelLegs }
              : existing.teamConfig?.maxParallelLegs !== undefined
                ? { maxParallelLegs: existing.teamConfig.maxParallelLegs }
                : {}),
          }
        : undefined;

      const res = updateBotTeam(db, args.botId, {
        ...(args.role !== undefined ? { role: args.role } : {}),
        ...(teamConfig !== undefined ? { teamConfig } : {}),
      });
      if (!res.ok) return `error: [${res.code}] ${res.error}`;
      onMutated?.({ action: "update", id: res.botId });
      return JSON.stringify({
        ok: true,
        botId: res.botId,
        role: res.role,
        parentPosture: res.parentPosture,
        teamConfig: res.teamConfig,
      });
    },
  });

  return [listFleetBotsTool, getBotTeamTool, updateBotTeamTool];
}
