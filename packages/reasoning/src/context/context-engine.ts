// File: src/context/context-engine.ts
//
// ContextEngine — static system prompt builders used by the kernel's think phase.
// Renders environment context, tool schemas, task description, and rules into
// the system prompt each iteration via buildStaticContext().

import type { ContextProfile } from "./context-profile.js";
import type { ToolSchema } from "../kernel/capabilities/attend/tool-formatting.js";
import {
  formatToolSchemas,
  formatToolSchemaCompact,
  formatToolSchemaMicro,
} from "../kernel/capabilities/attend/tool-formatting.js";

// ── Types ────────────────────────────────────────────────────────────────────

/** Input for the static system prompt builder. */
export interface StaticContextInput {
  task: string;
  profile: ContextProfile;
  availableToolSchemas?: readonly ToolSchema[];
  requiredTools?: readonly string[];
  /** Custom environment context key-value pairs (merged with auto-detected defaults) */
  environmentContext?: Readonly<Record<string, string>>;
}

// ── Static Context Builders ─────────────────────────────────────────────────

/**
 * Time granularity of the `Environment:` block. The block is part of the cached
 * system-prompt PREFIX (Anthropic `cache_control: ephemeral`; OpenAI auto-prefix).
 * A minute-precision `Time:` line changes every call → invalidates that prefix
 * every minute → multi-iteration runs and repeat sessions miss the cache and
 * re-bill the full system prompt + tool list at full price instead of ~10%
 * (`cache_read`). Default `"date"` keeps the temporal grounding agents actually
 * need (the DATE — prevents stale-date hallucination) while leaving the prefix
 * STABLE across the cache TTL. `"minute"`/`"second"` restore precise time for
 * agents that genuinely need it (control-first opt-in).
 */
export type EnvTimePrecision = "date" | "minute" | "second";

/** Resolve the env-block time precision: explicit > `RA_ENV_TIME_PRECISION` > "date". */
export function resolveEnvTimePrecision(
  env: NodeJS.ProcessEnv = process.env,
): EnvTimePrecision {
  const v = env.RA_ENV_TIME_PRECISION;
  return v === "minute" || v === "second" ? v : "date";
}

/**
 * The labels of the lines {@link buildEnvironmentContext} computes itself. A
 * custom field under one of these exact (case-sensitive) labels replaces that
 * line's value in place instead of adding a second line: `{ Date: "Monday,
 * December 1, 2026" }` pins the date, so a replayed or forked run can show the
 * model the recorded date instead of the clock's.
 */
export const BUILT_IN_ENVIRONMENT_LABELS = ["Date", "Time", "Timezone", "Platform"] as const;

const BUILT_IN_LABEL_SET: ReadonlySet<string> = new Set(BUILT_IN_ENVIRONMENT_LABELS);

/** Format the standard `Date:` value (`Weekday, Month D, YYYY` in `en-US`). */
export function formatEnvDate(now: Date = new Date()): string {
  return now.toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

/**
 * Pin `Date` once on an environment-context record so multi-iteration runs
 * crossing midnight (`23:59:59 -> 00:00:01`) keep a byte-identical system
 * prompt prefix (zero `prefix-hash-drift`). Preserves any caller-supplied `Date`.
 */
export function pinEnvironmentDate(
  environmentContext?: Readonly<Record<string, string>>,
  now: Date = new Date(),
): Readonly<Record<string, string>> {
  if (environmentContext?.Date !== undefined) return environmentContext;
  return { ...(environmentContext ?? {}), Date: formatEnvDate(now) };
}

/**
 * Build environment context — date, (optional) time, timezone, platform, and
 * custom fields. Always included so the agent knows the current temporal context
 * without tool calls. The TIME line is gated by `precision` (default "date") for
 * KV-cache prefix stability — see {@link EnvTimePrecision}. A custom field named
 * like a built-in line ({@link BUILT_IN_ENVIRONMENT_LABELS}) supplies that
 * line's value; the clock and the host are read only for lines it leaves unset.
 */
export function buildEnvironmentContext(
  custom?: Readonly<Record<string, string>>,
  precision: EnvTimePrecision = resolveEnvTimePrecision(),
): string {
  const pinned = (label: (typeof BUILT_IN_ENVIRONMENT_LABELS)[number]): string | undefined => custom?.[label];
  let clock: Date | undefined;
  const now = (): Date => (clock ??= new Date());
  const lines: string[] = [
    `Date: ${pinned("Date") ?? formatEnvDate(now())}`,
  ];
  // Minute/second precision is opt-in: it breaks the cached system-prompt prefix.
  const timeShown = precision === "minute" || precision === "second";
  if (timeShown) {
    lines.push(
      `Time: ${pinned("Time") ?? now().toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
        ...(precision === "second" ? { second: "2-digit" as const } : {}),
        hour12: true,
      })}`,
    );
  }
  lines.push(`Timezone: ${pinned("Timezone") ?? Intl.DateTimeFormat().resolvedOptions().timeZone}`);
  lines.push(
    `Platform: ${pinned("Platform") ?? (typeof process !== "undefined" ? `${process.platform} (${process.arch})` : "unknown")}`,
  );
  if (custom) {
    for (const [k, v] of Object.entries(custom)) {
      // A built-in label already rendered above (a `Time` field without a time line still lists).
      if (BUILT_IN_LABEL_SET.has(k) && (k !== "Time" || timeShown)) continue;
      lines.push(`${k}: ${v}`);
    }
  }
  return `Environment:\n${lines.join("\n")}`;
}

/**
 * Prepend the standard `Environment:` block (date, time, timezone, platform,
 * plus optional custom fields) to a system prompt. Use at direct LLM call
 * sites that bypass `ContextManager`/`buildStaticContext` — e.g. plan-execute
 * analysis steps, reflexion critique/refine, ToT BFS expansion, code-action
 * generation. Without this, those calls produce text-output steps with no
 * date in context (agents can't transcribe a date they were never given).
 *
 * Skip this for stripped-prompt JSON paths (planners, classifiers,
 * structured-output) where any extra block can break structured parsing.
 */
export function withEnvContext(
  systemPrompt: string | undefined,
  environmentContext?: Readonly<Record<string, string>>,
): string {
  const sp = systemPrompt?.trim();
  if (sp && /^Environment:\nDate:/m.test(sp)) return systemPrompt!;
  const env = buildEnvironmentContext(environmentContext);
  return sp ? `${env}\n\n${systemPrompt}` : env;
}

// buildStaticContext wrapper deleted (Phase 1b, 2026-07-07) — only caller was
// the dead APC stack; the primitives below are the live API.

// ── Private Helpers ──────────────────────────────────────────────────────────

/**
 * Build the initial tool section from schemas.
 * Native FC is always active — lists tool names/purposes without ACTION: instructions.
 */
export function buildToolReference(
  _task: string,
  availableToolSchemas?: readonly ToolSchema[],
  requiredTools?: readonly string[],
  toolSchemaDetail?: "names-only" | "names-and-types" | "full",
  tier?: string,
  /** `harness.compactCallConstraints`: compact lines keep value constraints and enum values. */
  compactCallConstraints = false,
): string {
  if (!availableToolSchemas || availableToolSchemas.length === 0) {
    return "No tools available for this task.";
  }

  const detail = toolSchemaDetail ?? "full";
  const compactLine = (t: ToolSchema): string => formatToolSchemaCompact(t, compactCallConstraints);

  // Tier-adaptive compression (only when full schema verbosity is requested — preserves names-only/names-and-types overrides)
  if (tier === "local" && detail === "full") {
    const required = new Set(requiredTools ?? []);
    const requiredSchemas = availableToolSchemas.filter((t) => required.has(t.name));
    const otherSchemas = availableToolSchemas.filter((t) => !required.has(t.name));
    const lines: string[] = [];
    if (requiredSchemas.length > 0) {
      lines.push("Required tools (call these):");
      lines.push(...requiredSchemas.map(compactLine));
    }
    if (otherSchemas.length > 0) {
      if (lines.length > 0) lines.push("Other available tools:");
      else lines.push("Available tools:");
      lines.push(...otherSchemas.map(formatToolSchemaMicro));
    }
    return lines.join("\n");
  }

  if (tier === "mid" && detail === "full") {
    const toolLines = availableToolSchemas.map(compactLine).join("\n");
    return `Available Tools:\n${toolLines}`;
  }

  // large / frontier / unspecified (or explicit names-only override) — existing behavior preserved exactly

  if (detail === "names-only") {
    const names = availableToolSchemas.map((t) => t.name).join(", ");
    return `Available Tools: ${names}`;
  }
  if (detail === "names-and-types" || availableToolSchemas.length > 20) {
    const toolLines = availableToolSchemas.map(compactLine).join("\n");
    return `Available Tools:\n${toolLines}`;
  }
  const toolLines = formatToolSchemas(availableToolSchemas);
  return `Available Tools:\n${toolLines}`;
}

/**
 * Build the RULES block with dynamic entries for required tools and delegation.
 * Tier-adaptive: local/mid models get 5 core rules; large/frontier get full set.
 */
export function buildRules(
  availableToolSchemas?: readonly ToolSchema[],
  requiredTools?: readonly string[],
  tier?: "local" | "mid" | "large" | "frontier",
): string {
  const t = tier ?? "mid";
  const hasSpawnAgent = availableToolSchemas?.some((s) => s.name === "spawn-agent");
  const hasStoredResults = availableToolSchemas?.some((s) => s.name === "recall");
  const hasNamespacedTools = availableToolSchemas?.some((s) => s.name.includes("/"));

  // Core rules — always included, small-model-safe count
  const rules: string[] = [
    "1. When actions are independent, issue multiple tool calls in the same response — they run in parallel. For N separate items (currencies, files, URLs, users), make ONE call per item all in the same response rather than one combined query.",
    hasNamespacedTools
      ? "2. Use EXACT tool names and parameter names from the tool reference. MCP tools require the full listed prefix, and you must never invent prefixes or namespaces (for example, do not create `google:search` unless it appears in Available Tools)."
      : "2. Use EXACT tool names and parameter names from the tool reference. Do not invent prefixes or namespaces (for example, do not create `google:search` unless it appears in Available Tools).",
    "3. Do NOT fabricate data. Only use information from tool results.",
    "4. Do NOT repeat identical calls (same tool + same arguments). New calls with different arguments are fine.",
  ];

  let ruleNum = 5;

  // Required tools rule — always included when applicable
  if (requiredTools && requiredTools.length > 0) {
    rules.push(
      `${ruleNum++}. ⭐ REQUIRED tools MUST be called before giving FINAL ANSWER.`,
    );
  }

  // Conditional rules — only for larger models or when the feature is active
  if (t === "large" || t === "frontier") {
    if (hasStoredResults) {
      rules.push(
        `${ruleNum++}. Large tool results are stored automatically. Use recall(key) to retrieve full content when needed.`,
      );
    }
    if (hasSpawnAgent) {
      rules.push(
        `${ruleNum++}. DELEGATION: spawn-agent has NO context. Include ALL values (numbers, URLs, IDs) in the "task" field.`,
      );
    }
  } else {
    // For local/mid: only add recall rule if recall is available (concise version)
    if (hasStoredResults) {
      rules.push(
        `${ruleNum++}. Large results are stored automatically. Use recall(key) to retrieve them.`,
      );
    }
    if (hasSpawnAgent) {
      rules.push(
        `${ruleNum++}. spawn-agent has NO context. Put ALL values in the "task" field.`,
      );
    }
  }

  return `RULES:\n${rules.join("\n")}`;
}
