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
  /** Full error detail preserved for drill-in (`SubAgentSessionSheet`) while the pill stays compact and single-line. */
  readonly errorDetail?: string;
  /** Count of failed children when a batch `spawn-agents` call failed as a whole. */
  readonly failedCount?: number;
  readonly subAgentKey?: string;
}

const SPAWN_TOOLS = new Set(["spawn-agent", "spawn-agents"]);
const MAX_PILL_SUMMARY_CHARS = 48;

/** True when a tool call name is `spawn-agent` or `spawn-agents`. */
export function isSpawnAgentToolCall(toolName: string): boolean {
  return SPAWN_TOOLS.has(toolName);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmpty(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseJsonValue(raw: string | undefined): unknown {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

function isRawToolError(text: string | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  return /^\[?\s*tool error\b/i.test(trimmed) || /^spawn-agents?\s*:/i.test(trimmed);
}

/**
 * Clamp a failure reason for inline pill display: never leak raw `[Tool error: ...]`
 * dumps, multi-line traces, or long paragraphs inside a rounded pill.
 */
export function compactFailedPillSummary(raw: string | undefined, fallback = "Failed"): string {
  const trimmed = nonEmpty(raw);
  if (!trimmed) return fallback;
  if (
    isRawToolError(trimmed) ||
    /^error\s*:/i.test(trimmed) ||
    trimmed.includes("\n") ||
    trimmed.includes("\r") ||
    trimmed.length > MAX_PILL_SUMMARY_CHARS
  ) {
    return fallback;
  }
  return trimmed;
}

function extractFailedBatchCount(
  rawBatch: readonly unknown[] | null,
  rawError: string | undefined,
): number | undefined {
  if (rawBatch && rawBatch.length > 0) return rawBatch.length;
  if (rawError) {
    const match = /\ball\s+(\d+)\s+sub-agents?\s+failed\b/i.exec(rawError);
    if (match?.[1]) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

function extractCallErrorDetail(
  call: ChatToolCall,
  resultObj: Record<string, unknown> | null,
  matchReason?: string,
): string | undefined {
  return (
    nonEmpty(call.error) ??
    (isRawToolError(call.result) ? nonEmpty(call.result) : undefined) ??
    (call.status === "failed" ? nonEmpty(call.result) : undefined) ??
    nonEmpty(resultObj?.error) ??
    (call.status === "failed" || resultObj?.success === false ? nonEmpty(resultObj?.summary) : undefined) ??
    nonEmpty(matchReason)
  );
}

/** Extract clickable status pill descriptors from a `spawn-agent` / `spawn-agents` tool call. */
export function spawnAgentPillsFromToolCall(
  call: ChatToolCall,
  subAgents: readonly ChatSubAgent[] = [],
  pendingSubAgentNames: ReadonlySet<string> = new Set(),
): readonly SpawnAgentPillView[] {
  if (!isSpawnAgentToolCall(call.name)) return [];
  const args = isRecord(call.args) ? call.args : {};
  const parsedResult = parseJsonValue(call.result);
  const resultObj = isRecord(parsedResult) ? parsedResult : null;

  // Batch `spawn-agents` (runtime schema uses `args.tasks`; legacy callers may pass `args.agents`).
  if (call.name === "spawn-agents") {
    const rawBatch = Array.isArray(args.tasks)
      ? args.tasks
      : Array.isArray(args.agents)
        ? args.agents
        : null;
    const resultArray = Array.isArray(parsedResult)
      ? parsedResult
      : resultObj && Array.isArray(resultObj.results)
        ? resultObj.results
        : null;
    const allResultsFailed =
      resultArray !== null &&
      resultArray.length > 0 &&
      resultArray.every(
        (item) =>
          isRecord(item) && (item.success === false || item.status === "failed" || item.status === "error"),
      );
    const wholeBatchFailed =
      call.status === "failed" ||
      isRawToolError(call.error) ||
      isRawToolError(call.result) ||
      allResultsFailed;

    if (wholeBatchFailed) {
      const joinedItemErrors =
        resultArray
          ?.map((item) => {
            if (!isRecord(item)) return "";
            const itemName = nonEmpty(item.subAgentName) ?? nonEmpty(item.name);
            const itemMsg = nonEmpty(item.error) ?? nonEmpty(item.summary);
            if (!itemMsg) return "";
            return itemName ? `${itemName}: ${itemMsg}` : itemMsg;
          })
          .filter(Boolean)
          .join(" | ") || undefined;
      const errorDetail =
        extractCallErrorDetail(call, resultObj) ?? nonEmpty(joinedItemErrors);
      const failedCount = extractFailedBatchCount(rawBatch, errorDetail);
      const singleEntry = rawBatch && rawBatch.length === 1 && isRecord(rawBatch[0]) ? rawBatch[0] : null;
      const singleName = nonEmpty(singleEntry?.name);
      const name =
        failedCount !== undefined && failedCount > 1
          ? "Sub-agents"
          : singleName ?? (rawBatch === null ? "Sub-agents" : "Sub-agent");
      const summary =
        failedCount !== undefined && failedCount > 1
          ? `${failedCount} failed`
          : compactFailedPillSummary(errorDetail, "Failed");
      return [
        {
          id: call.id,
          name,
          status: "failed",
          background: args.background === true,
          ...(call.durationMs !== undefined ? { elapsedMs: call.durationMs } : {}),
          summary,
          ...(errorDetail ? { errorDetail } : {}),
          ...(failedCount !== undefined && failedCount > 1 ? { failedCount } : {}),
        },
      ];
    }

    if (rawBatch && rawBatch.length > 0) {
      return rawBatch.map((rawAgent, idx) => {
        const a = isRecord(rawAgent) ? rawAgent : {};
        const resItem = resultArray && isRecord(resultArray[idx]) ? resultArray[idx] : null;
        const name =
          nonEmpty(a.name) ??
          nonEmpty(resItem?.name) ??
          nonEmpty(resItem?.subAgentName) ??
          `Agent ${idx + 1}`;
        const childId = nonEmpty(resItem?.childId) ?? nonEmpty(resItem?.id);
        const background =
          a.background === true ||
          args.background === true ||
          resItem?.background === true ||
          resItem?.status === "running" ||
          resItem?.status === "spawned";
        const match = subAgents.find(
          (sa) => sa.name === name || (childId !== undefined && sa.key.includes(childId)),
        );
        const needsApproval = pendingSubAgentNames.has(name);
        const itemFailed =
          resItem?.success === false || resItem?.status === "failed" || resItem?.status === "error";
        const status: SpawnAgentPillView["status"] = needsApproval
          ? "waiting"
          : match
            ? match.status === "running"
              ? "running"
              : match.status === "failed"
                ? "failed"
                : "done"
            : itemFailed
              ? "failed"
              : call.status === "running" || background
                ? "running"
                : "done";
        const itemError =
          status === "failed"
            ? nonEmpty(resItem?.error) ?? nonEmpty(resItem?.summary) ?? nonEmpty(match?.reason)
            : undefined;
        return {
          id: childId ?? `${call.id}:${idx}`,
          ...(childId ? { childId } : {}),
          name,
          status,
          background,
          ...(match?.startedAt ? { elapsedMs: Math.max(0, (match.endedAt ?? Date.now()) - match.startedAt) } : {}),
          ...(match?.tokens ? { tokens: match.tokens } : {}),
          ...(match ? { subAgentKey: match.key } : {}),
          summary: needsApproval
            ? "Paused — waiting on you"
            : status === "running"
              ? background
                ? "Running in background"
                : "Running"
              : status === "failed"
                ? compactFailedPillSummary(itemError, "Failed")
                : "Completed",
          ...(itemError ? { errorDetail: itemError } : {}),
        };
      });
    }
  }

  const argName = nonEmpty(args.name);
  const resName = nonEmpty(resultObj?.name) ?? nonEmpty(resultObj?.subAgentName);
  const childId = nonEmpty(resultObj?.childId) ?? nonEmpty(resultObj?.id);
  const name = argName ?? resName ?? (childId ? `Sub-agent ${childId.slice(0, 8)}` : "Sub-agent");
  const background =
    args.background === true ||
    resultObj?.background === true ||
    resultObj?.status === "running" ||
    resultObj?.status === "spawned";
  const rawFailure =
    call.status === "failed" ||
    isRawToolError(call.error) ||
    isRawToolError(call.result) ||
    resultObj?.success === false ||
    resultObj?.status === "failed" ||
    resultObj?.status === "error";
  const preStartFailure = rawFailure && childId === undefined;
  const match = preStartFailure
    ? undefined
    : subAgents.find(
        (sa) => sa.name === name || (childId !== undefined && sa.key.includes(childId)),
      );
  const needsApproval = !preStartFailure && pendingSubAgentNames.has(name);

  let status: SpawnAgentPillView["status"];
  if (needsApproval) {
    status = "waiting";
  } else if (match) {
    status = match.status === "running" ? "running" : match.status === "failed" ? "failed" : "done";
  } else if (rawFailure) {
    status = "failed";
  } else if (call.status === "running" || background) {
    status = "running";
  } else {
    status = "done";
  }

  const errorDetail =
    status === "failed" ? extractCallErrorDetail(call, resultObj, match?.reason) : undefined;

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
            ? compactFailedPillSummary(errorDetail, "Failed")
            : "Completed",
      ...(errorDetail ? { errorDetail } : {}),
    },
  ];
}

function isGenericSubAgentName(name: string): boolean {
  return /^sub-agents?$/i.test(name.trim());
}

function isPreStartFailedPill(pill: SpawnAgentPillView): boolean {
  return pill.status === "failed" && pill.childId === undefined && pill.subAgentKey === undefined;
}

function normalizeErrorText(error: string | undefined): string {
  return (error ?? "").trim().replace(/\s+/g, " ");
}

function mergeErrorDetails(
  existing: string | undefined,
  incoming: string | undefined,
): string | undefined {
  const a = nonEmpty(existing);
  const b = nonEmpty(incoming);
  if (!a) return b;
  if (!b) return a;
  const normA = normalizeErrorText(a);
  const normB = normalizeErrorText(b);
  if (normA === normB || normA.includes(normB)) return a;
  if (normB.includes(normA)) return b;
  return `${a}\n\n${b}`;
}

function mergeFailedPills(
  existing: SpawnAgentPillView,
  incoming: SpawnAgentPillView,
): SpawnAgentPillView {
  const failedCount = Math.max(existing.failedCount ?? 0, incoming.failedCount ?? 0);
  const existingGeneric = isGenericSubAgentName(existing.name);
  const incomingGeneric = isGenericSubAgentName(incoming.name);
  let name = existing.name;
  if (existingGeneric && !incomingGeneric) {
    name = incoming.name;
  } else if (existingGeneric && incomingGeneric && (failedCount > 1 || incoming.name === "Sub-agents")) {
    name = "Sub-agents";
  }
  const errorDetail = mergeErrorDetails(existing.errorDetail, incoming.errorDetail);
  const summary =
    failedCount > 1
      ? `${failedCount} failed`
      : existing.summary !== "Failed"
        ? existing.summary
        : incoming.summary;
  const elapsedMs = existing.elapsedMs ?? incoming.elapsedMs;
  const tokens = existing.tokens ?? incoming.tokens;
  const subAgentKey = existing.subAgentKey ?? incoming.subAgentKey;
  const childId = existing.childId ?? incoming.childId;
  return {
    id: existing.id,
    ...(childId ? { childId } : {}),
    name,
    status: "failed",
    background: existing.background || incoming.background,
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(subAgentKey ? { subAgentKey } : {}),
    summary,
    ...(errorDetail ? { errorDetail } : {}),
    ...(failedCount > 1 ? { failedCount } : {}),
  };
}

function applyManageAgentContinue(
  out: SpawnAgentPillView[],
  call: ChatToolCall,
  subAgents: readonly ChatSubAgent[],
  pendingSubAgentNames: ReadonlySet<string>,
): void {
  if (call.name !== "manage-agents") return;
  const args = isRecord(call.args) ? call.args : {};
  if (nonEmpty(args.action)?.toLowerCase() !== "continue") return;

  const parsedResult = parseJsonValue(call.result);
  const resultObj = isRecord(parsedResult) ? parsedResult : null;
  const targetId =
    nonEmpty(resultObj?.continuedFrom) ??
    nonEmpty(resultObj?.id) ??
    nonEmpty(resultObj?.childId) ??
    nonEmpty(args.id) ??
    nonEmpty(args.agentId) ??
    nonEmpty(args.childId);
  const targetName =
    nonEmpty(resultObj?.name) ??
    nonEmpty(args.name) ??
    nonEmpty(args.agent);

  const idx = out.findIndex(
    (p) =>
      (targetId !== undefined && (p.childId === targetId || p.id === targetId || p.subAgentKey === targetId)) ||
      (targetName !== undefined && p.name.toLowerCase() === targetName.toLowerCase()),
  );
  if (idx < 0) return;

  const prev = out[idx]!;
  const match = subAgents.find(
    (sa) =>
      (targetId !== undefined && (sa.key === targetId || sa.key.includes(targetId))) ||
      sa.name.toLowerCase() === prev.name.toLowerCase(),
  );
  const needsApproval = pendingSubAgentNames.has(prev.name);
  const rawStatus = nonEmpty(resultObj?.status)?.toLowerCase();
  const resultFailed =
    call.status === "failed" ||
    resultObj?.ok === false ||
    resultObj?.success === false ||
    rawStatus === "failed" ||
    rawStatus === "error";
  const resultRunning = call.status === "running" || rawStatus === "running" || rawStatus === "spawned";

  let status: SpawnAgentPillView["status"];
  if (needsApproval) {
    status = "waiting";
  } else if (match) {
    status = match.status === "running" ? "running" : match.status === "failed" ? "failed" : "done";
  } else if (resultRunning) {
    status = "running";
  } else if (resultFailed) {
    status = "failed";
  } else {
    status = "done";
  }

  const resTokens =
    typeof resultObj?.cumulativeTokensUsed === "number"
      ? resultObj.cumulativeTokensUsed
      : typeof resultObj?.tokensUsed === "number"
        ? resultObj.tokensUsed
        : undefined;
  const tokens =
    match?.tokens !== undefined
      ? match.tokens
      : resTokens !== undefined
        ? Math.max(prev.tokens ?? 0, resTokens)
        : prev.tokens;
  const errorDetail =
    status === "failed" ? extractCallErrorDetail(call, resultObj, match?.reason) : undefined;

  out[idx] = {
    ...prev,
    status,
    ...(tokens !== undefined ? { tokens } : {}),
    ...(match ? { subAgentKey: match.key } : {}),
    summary: needsApproval
      ? "Paused — waiting on you"
      : status === "running"
        ? prev.background
          ? "Running in background"
          : "Running"
        : status === "failed"
          ? compactFailedPillSummary(errorDetail, "Failed")
          : "Completed",
    ...(errorDetail ? { errorDetail } : { errorDetail: undefined }),
  };
}

/**
 * Extract deduplicated status pills across all `spawn-agent` / `spawn-agents` calls
 * in a turn, collapsing twin/repeated failed pre-start retry pills and updating
 * existing pills in place when `manage-agents` continues a subagent.
 */
export function spawnAgentPillsFromToolCalls(
  toolCalls: readonly ChatToolCall[] | undefined,
  subAgents: readonly ChatSubAgent[] = [],
  pendingSubAgentNames: ReadonlySet<string> = new Set(),
): readonly SpawnAgentPillView[] {
  if (!toolCalls || toolCalls.length === 0) return [];
  const out: SpawnAgentPillView[] = [];
  for (const call of toolCalls) {
    if (call.name === "manage-agents") {
      applyManageAgentContinue(out, call, subAgents, pendingSubAgentNames);
      continue;
    }
    const callPills = spawnAgentPillsFromToolCall(call, subAgents, pendingSubAgentNames);
    for (const pill of callPills) {
      const byId = out.findIndex((p) => p.id === pill.id);
      if (byId >= 0) {
        const prev = out[byId]!;
        out[byId] = prev.status === "failed" && pill.status === "failed" ? mergeFailedPills(prev, pill) : pill;
        continue;
      }
      if (pill.subAgentKey !== undefined) {
        const bySubKey = out.findIndex((p) => p.subAgentKey === pill.subAgentKey);
        if (bySubKey >= 0) {
          out[bySubKey] = pill;
          continue;
        }
      }
      if (pill.status === "failed") {
        const pillPreStart = isPreStartFailedPill(pill);
        if (
          pillPreStart &&
          !isGenericSubAgentName(pill.name) &&
          out.some((prev) => prev.status !== "failed" && prev.name.toLowerCase() === pill.name.toLowerCase())
        ) {
          continue;
        }
        const nextErr = normalizeErrorText(pill.errorDetail);
        const dupIdx = out.findIndex((prev) => {
          if (prev.status !== "failed") return false;
          const sameName = prev.name.toLowerCase() === pill.name.toLowerCase();
          const bothGeneric = isGenericSubAgentName(prev.name) && isGenericSubAgentName(pill.name);
          const bothPreStart = isPreStartFailedPill(prev) && pillPreStart;
          // Collapse repeated pre-start retries for the same agent name (even with different validation errors)
          // or a generic pre-start failure followed by a named pre-start retry.
          if (bothPreStart && (sameName || bothGeneric || isGenericSubAgentName(prev.name))) {
            return true;
          }
          if (!sameName && !bothGeneric) return false;
          const prevErr = normalizeErrorText(prev.errorDetail);
          return (
            prevErr === nextErr ||
            prevErr === "" ||
            nextErr === "" ||
            prevErr.includes(nextErr) ||
            nextErr.includes(prevErr)
          );
        });
        if (dupIdx >= 0) {
          out[dupIdx] = mergeFailedPills(out[dupIdx]!, pill);
          continue;
        }
      } else if (!isGenericSubAgentName(pill.name)) {
        // A subsequent retry for this agent name started or completed: drop any superseded
        // pre-start failure pills for the same name while preserving distinct active/completed runs.
        const lower = pill.name.toLowerCase();
        for (let i = out.length - 1; i >= 0; i -= 1) {
          const prev = out[i]!;
          if (isPreStartFailedPill(prev) && prev.name.toLowerCase() === lower) {
            out.splice(i, 1);
          }
        }
      }
      out.push(pill);
    }
  }
  return out;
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

/** Synthesize `ChatSubAgent` records from `spawn-agent` / `spawn-agents` tool calls not yet present in `turn.subAgents` so the unified `Agents` popover and pill drill-in sheet work cleanly. */
export function syntheticSubAgentsFromToolCalls(
  toolCalls: readonly ChatToolCall[] | undefined,
  existingSubAgents: readonly ChatSubAgent[] | undefined,
): readonly ChatSubAgent[] {
  if (!toolCalls || toolCalls.length === 0) return [];
  const existing = existingSubAgents ?? [];
  const pills = spawnAgentPillsFromToolCalls(toolCalls, existing);
  const out: ChatSubAgent[] = [];
  for (const pill of pills) {
    if (pill.subAgentKey !== undefined) continue;
    const key = pill.childId ?? pill.id;
    if (existing.some((sa) => sa.key === key || sa.name === pill.name)) continue;
    if (out.some((sa) => sa.key === key || sa.name === pill.name)) continue;
    out.push({
      key,
      name: pill.name,
      depth: 1,
      status: pill.status === "failed" ? "failed" : pill.status === "done" ? "done" : "running",
      ...(pill.status === "failed" ? { reason: pill.errorDetail ?? pill.summary } : {}),
      startedAt: Date.now() - (pill.elapsedMs ?? 0),
      ...(pill.status === "done" || pill.status === "failed" ? { endedAt: Date.now() } : {}),
      turn: {
        id: 0,
        role: "assistant",
        content: pill.status === "failed" ? "" : pill.summary,
        tokensUsed: pill.tokens ?? 0,
        ts: Date.now(),
        streaming: pill.status === "running",
      },
    });
  }
  return out;
}
