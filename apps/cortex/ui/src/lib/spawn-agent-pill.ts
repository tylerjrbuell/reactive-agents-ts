/**
 * Pure parser for `spawn-agent` / `spawn-agents` tool calls so Chat turn rows
 * and the unified `Agents` popover render crisp clickable status pills instead
 * of raw `{"childId":...}` JSON.
 */
import type { ChatToolCall } from "./stores/chat-store.js";
import type { ChatSubAgent } from "./sub-agent-view.js";

/** Structured status pill rendered on a `spawn-agent` / `spawn-agents` turn row. */
export interface SpawnAgentPillView {
  readonly id: string;
  readonly childId?: string;
  readonly name: string;
  readonly status: "running" | "waiting" | "done" | "failed";
  readonly background: boolean;
  readonly elapsedMs?: number;
  readonly tokens?: number;
  readonly summary: string;
  readonly subAgentKey?: string;
}

const SPAWN_TOOLS = new Set(["spawn-agent", "spawn-agents"]);

/** True when a tool call name is `spawn-agent` or `spawn-agents`. */
export function isSpawnAgentToolCall(toolName: string): boolean {
  return SPAWN_TOOLS.has(toolName);
}

function parseJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Extract clickable status pill descriptors from a `spawn-agent` / `spawn-agents` tool call. */
export function spawnAgentPillsFromToolCall(
  call: ChatToolCall,
  subAgents: readonly ChatSubAgent[] = [],
  pendingSubAgentNames: ReadonlySet<string> = new Set(),
): readonly SpawnAgentPillView[] {
  if (!isSpawnAgentToolCall(call.name)) return [];
  const args =
    call.args && typeof call.args === "object" && !Array.isArray(call.args)
      ? (call.args as Record<string, unknown>)
      : {};
  const resultObj = parseJsonObject(call.result);

  // Batch `spawn-agents` with `agents: [...]`
  if (call.name === "spawn-agents" && Array.isArray(args.agents)) {
    return args.agents.map((rawAgent, idx) => {
      const a =
        rawAgent && typeof rawAgent === "object" && !Array.isArray(rawAgent)
          ? (rawAgent as Record<string, unknown>)
          : {};
      const name = typeof a.name === "string" && a.name.trim() ? a.name.trim() : `Agent ${idx + 1}`;
      const match = subAgents.find((sa) => sa.name === name);
      const needsApproval = pendingSubAgentNames.has(name);
      const status: SpawnAgentPillView["status"] = needsApproval
        ? "waiting"
        : match
          ? match.status === "running"
            ? "running"
            : match.status === "failed"
              ? "failed"
              : "done"
          : call.status === "failed"
            ? "failed"
            : call.status === "running" || a.background === true
              ? "running"
              : "done";
      return {
        id: `${call.id}:${idx}`,
        name,
        status,
        background: a.background === true,
        ...(match?.startedAt ? { elapsedMs: Math.max(0, (match.endedAt ?? Date.now()) - match.startedAt) } : {}),
        ...(match?.tokens ? { tokens: match.tokens } : {}),
        ...(match ? { subAgentKey: match.key } : {}),
        summary: needsApproval
          ? "Paused — waiting on you"
          : status === "running"
            ? "Running in background"
            : status === "failed"
              ? match?.reason || "Failed"
              : "Completed",
      };
    });
  }

  const argName = typeof args.name === "string" && args.name.trim() ? args.name.trim() : undefined;
  const resName =
    typeof resultObj?.name === "string" && resultObj.name.trim() ? resultObj.name.trim() : undefined;
  const childId =
    typeof resultObj?.childId === "string" && resultObj.childId.trim()
      ? resultObj.childId.trim()
      : typeof resultObj?.id === "string" && resultObj.id.trim()
        ? resultObj.id.trim()
        : undefined;
  const name = argName ?? resName ?? (childId ? `Sub-agent ${childId.slice(0, 8)}` : "Sub-agent");
  const background =
    args.background === true ||
    resultObj?.background === true ||
    resultObj?.status === "running" ||
    resultObj?.status === "spawned";
  const match = subAgents.find(
    (sa) => sa.name === name || (childId !== undefined && sa.key.includes(childId)),
  );
  const needsApproval = pendingSubAgentNames.has(name);

  let status: SpawnAgentPillView["status"];
  if (needsApproval) {
    status = "waiting";
  } else if (match) {
    status = match.status === "running" ? "running" : match.status === "failed" ? "failed" : "done";
  } else if (call.status === "failed") {
    status = "failed";
  } else if (call.status === "running" || background) {
    status = "running";
  } else {
    status = "done";
  }

  return [
    {
      id: childId ?? call.id,
      ...(childId ? { childId } : {}),
      name,
      status,
      background,
      ...(match?.startedAt
        ? { elapsedMs: Math.max(0, (match.endedAt ?? Date.now()) - match.startedAt) }
        : call.durationMs !== undefined
          ? { elapsedMs: call.durationMs }
          : {}),
      ...(match?.tokens ? { tokens: match.tokens } : {}),
      ...(match ? { subAgentKey: match.key } : {}),
      summary: needsApproval
        ? "Paused — waiting on you"
        : status === "running"
          ? background
            ? "Running in background"
            : "Running"
          : status === "failed"
            ? match?.reason || call.error || "Failed"
            : "Completed",
    },
  ];
}

/**
 * Format a raw JSON observation returned by `spawn-agent` / `spawn-agents`
 * (e.g. `{"childId":"...","name":"Researcher","status":"running",...}`) into a
 * clean one-line human summary for `ReactLoopRows` so raw JSON is never printed
 * directly below the clickable subagent pill. Returns `null` when the
 * observation is not a structured spawn-agent JSON payload.
 */
export function formatSpawnLoopObservation(
  toolName: string,
  observation: string | undefined,
): { readonly summary: string; readonly rawJson: string } | null {
  if (!isSpawnAgentToolCall(toolName) || !observation) return null;
  const trimmed = observation.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      const names = parsed
        .map((entry) =>
          entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).name === "string"
            ? String((entry as Record<string, unknown>).name).trim()
            : "",
        )
        .filter(Boolean);
      const label = names.length > 0 ? names.join(", ") : `${parsed.length} sub-agents`;
      return { summary: `Spawned ${label}`, rawJson: trimmed };
    }
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      const hasSpawnShape =
        "childId" in obj ||
        "subAgent" in obj ||
        "agentId" in obj ||
        "status" in obj ||
        "agents" in obj;
      if (!hasSpawnShape) return null;
      const name =
        typeof obj.name === "string" && obj.name.trim()
          ? obj.name.trim()
          : typeof obj.childId === "string" && obj.childId.trim()
            ? `Sub-agent ${obj.childId.slice(0, 8)}`
            : "Sub-agent";
      const status = typeof obj.status === "string" ? obj.status.toLowerCase() : "";
      const summary =
        status === "running" || status === "spawned"
          ? `${name} · running in background`
          : status === "failed" || status === "error"
            ? `${name} · failed`
            : status === "completed" || status === "done"
              ? `${name} · completed`
              : `Spawned ${name}`;
      return { summary, rawJson: trimmed };
    }
  } catch {
    // Truncated JSON preview from oneLine(call.result, 140) — still extract clean fields if it looks like childId JSON.
    if (trimmed.includes('"childId"')) {
      const nameMatch = /"name"\s*:\s*"([^"]+)"/.exec(trimmed);
      const statusMatch = /"status"\s*:\s*"([^"]+)"/.exec(trimmed);
      const idMatch = /"childId"\s*:\s*"([^"]+)"/.exec(trimmed);
      const name = nameMatch?.[1] || (idMatch?.[1] ? `Sub-agent ${idMatch[1].slice(0, 8)}` : "Sub-agent");
      const status = statusMatch?.[1]?.toLowerCase() ?? "";
      const summary =
        status === "running" || status === "spawned"
          ? `${name} · running in background`
          : status === "failed" || status === "error"
            ? `${name} · failed`
            : status === "completed" || status === "done"
              ? `${name} · completed`
              : `Spawned ${name}`;
      return { summary, rawJson: trimmed };
    }
  }
  return null;
}

/** Synthesize `ChatSubAgent` records from `spawn-agent` tool calls not yet present in `turn.subAgents` so the unified `Agents` popover always lists background spawns in regular Chat. */
export function syntheticSubAgentsFromToolCalls(
  toolCalls: readonly ChatToolCall[] | undefined,
  existingSubAgents: readonly ChatSubAgent[] | undefined,
): readonly ChatSubAgent[] {
  if (!toolCalls || toolCalls.length === 0) return [];
  const existing = existingSubAgents ?? [];
  const out: ChatSubAgent[] = [];
  for (const call of toolCalls) {
    if (!isSpawnAgentToolCall(call.name)) continue;
    const pills = spawnAgentPillsFromToolCall(call, existing);
    for (const pill of pills) {
      if (pill.subAgentKey !== undefined) continue;
      if (existing.some((sa) => sa.name === pill.name)) continue;
      if (out.some((sa) => sa.name === pill.name)) continue;
      out.push({
        key: pill.childId ?? pill.id,
        name: pill.name,
        depth: 1,
        status: pill.status === "failed" ? "failed" : pill.status === "done" ? "done" : "running",
        startedAt: Date.now() - (pill.elapsedMs ?? 0),
        ...(pill.status === "done" || pill.status === "failed" ? { endedAt: Date.now() } : {}),
        turn: {
          id: 0,
          role: "assistant",
          content: pill.summary,
          tokensUsed: pill.tokens ?? 0,
          ts: Date.now(),
          streaming: pill.status === "running",
        },
      });
    }
  }
  return out;
}
