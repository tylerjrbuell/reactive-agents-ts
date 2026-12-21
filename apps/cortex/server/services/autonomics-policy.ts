/**
 * Strategy, Model Tier Profile, and Network Egress Policy validation & helpers
 * for Cortex Autonomics and agent config forwarding.
 *
 * Single shared contract with `@reactive-agents/reasoning` (`TIER_PROFILES`,
 * `resolveTierProfile`, `isModelTier`) and `@reactive-agents/runtime`
 * (`NetworkEgressPolicyOptions`).
 */
import {
  isModelTier,
  resolveTierProfile,
  TIER_PROFILES,
  type ModelTier,
} from "@reactive-agents/reasoning";
import type { NetworkEgressPolicyOptions } from "@reactive-agents/runtime";
import { asOptionalString, isRecord, type AutonomicValidationError } from "./autonomics-config.js";

/** Canonical reasoning strategy identifiers supported by Cortex and the framework. */
export const AUTONOMIC_STRATEGIES = [
  "adaptive",
  "reactive",
  "plan-execute-reflect",
  "tree-of-thought",
  "reflexion",
  "direct",
  "code-action",
  "blueprint",
] as const;

/** Supported reasoning strategy literal type. */
export type AutonomicStrategy = (typeof AUTONOMIC_STRATEGIES)[number];

const STRATEGY_SET: ReadonlySet<string> = new Set(AUTONOMIC_STRATEGIES);

/** Canonical model tier profile keys derived directly from `TIER_PROFILES`. */
export const AUTONOMIC_TIER_PROFILES = Object.keys(TIER_PROFILES) as readonly ModelTier[];

/** Compact read-only descriptor of a resolved `TierProfile` for UI explainability. */
export interface TierProfileSummary {
  readonly tier: ModelTier;
  readonly toolDisclosureMode: string;
  readonly toolSchemaBudget: number;
  readonly maxIterations: number;
  readonly toolResultMaxChars: number;
}

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * Normalize a user-entered domain or `*.domain` wildcard pattern for
 * {@link NetworkEgressPolicyOptions}. Strips accidental URL schemes/paths/ports
 * and lowercases; returns `null` when invalid.
 */
export function normalizeHostPattern(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed)) return null;

  let candidate = trimmed;
  if (candidate.startsWith("http://") || candidate.startsWith("https://")) {
    try {
      candidate = new URL(candidate).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    const slashIdx = candidate.indexOf("/");
    if (slashIdx >= 0) candidate = candidate.slice(0, slashIdx);
    const colonIdx = candidate.indexOf(":");
    if (colonIdx >= 0) candidate = candidate.slice(0, colonIdx);
  }

  if (!candidate || candidate.length > 253) return null;

  const wildcard = candidate.startsWith("*.");
  const bare = wildcard ? candidate.slice(2) : candidate;
  if (!bare) return null;

  const labels = bare.split(".");
  if (wildcard && labels.length < 2) return null;
  if (labels.some((label) => !HOST_LABEL_RE.test(label))) return null;

  return wildcard ? `*.${bare}` : bare;
}

/** Validate an incoming `strategy` field (`undefined` = omit, `null`/`""` = clear). */
export function validateAutonomicStrategy(
  raw: unknown,
): { readonly ok: true; readonly value: AutonomicStrategy | null | undefined } | AutonomicValidationError {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null || raw === "") return { ok: true, value: null };
  if (typeof raw !== "string") {
    return {
      ok: false,
      status: 400,
      code: "invalid-strategy",
      error: 'Field "strategy" must be a string or null.',
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!STRATEGY_SET.has(trimmed)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-strategy",
      error: `Unsupported strategy "${trimmed}". Expected one of: ${AUTONOMIC_STRATEGIES.join(", ")}.`,
    };
  }
  return { ok: true, value: trimmed as AutonomicStrategy };
}

/** Validate an incoming `tierProfile` field (`undefined` = omit, `null`/`""` = clear). */
export function validateAutonomicTierProfile(
  raw: unknown,
): { readonly ok: true; readonly value: ModelTier | null | undefined } | AutonomicValidationError {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null || raw === "") return { ok: true, value: null };
  if (typeof raw !== "string") {
    return {
      ok: false,
      status: 400,
      code: "invalid-tier-profile",
      error: 'Field "tierProfile" must be a string or null.',
    };
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return { ok: true, value: null };
  if (!isModelTier(trimmed)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-tier-profile",
      error: `Unsupported tierProfile "${trimmed}". Expected one of: ${AUTONOMIC_TIER_PROFILES.join(", ")}.`,
    };
  }
  return { ok: true, value: trimmed };
}

function normalizeHostList(
  raw: unknown,
  field: "allowedHosts" | "deniedHosts",
): { readonly ok: true; readonly value?: readonly string[] } | AutonomicValidationError {
  if (raw === undefined || raw === null) return { ok: true };
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-egress",
      error: `Field "egress.${field}" must be an array of hostnames or *.domain patterns.`,
    };
  }
  if (raw.length > 100) {
    return {
      ok: false,
      status: 400,
      code: "invalid-egress",
      error: `Field "egress.${field}" cannot exceed 100 entries.`,
    };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return {
        ok: false,
        status: 400,
        code: "invalid-egress",
        error: `Each entry in "egress.${field}" must be a string.`,
      };
    }
    const normalized = normalizeHostPattern(item);
    if (!normalized) {
      return {
        ok: false,
        status: 400,
        code: "invalid-egress",
        error: `Invalid hostname pattern "${item}" in "egress.${field}". Use a hostname (e.g. api.github.com) or wildcard (*.example.com).`,
      };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return { ok: true, value: out };
}

/** Validate and normalize an incoming `NetworkEgressPolicyOptions` object. */
export function validateAutonomicEgress(
  raw: unknown,
): { readonly ok: true; readonly value: NetworkEgressPolicyOptions | null | undefined } | AutonomicValidationError {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return { ok: true, value: null };
  if (!isRecord(raw)) {
    return {
      ok: false,
      status: 400,
      code: "invalid-egress",
      error: 'Field "egress" must be an object or null.',
    };
  }
  if (raw.allowOutbound !== undefined && typeof raw.allowOutbound !== "boolean") {
    return {
      ok: false,
      status: 400,
      code: "invalid-egress",
      error: 'Field "egress.allowOutbound" must be a boolean.',
    };
  }
  if (raw.allowPrivate !== undefined && typeof raw.allowPrivate !== "boolean") {
    return {
      ok: false,
      status: 400,
      code: "invalid-egress",
      error: 'Field "egress.allowPrivate" must be a boolean.',
    };
  }
  const allowed = normalizeHostList(raw.allowedHosts, "allowedHosts");
  if (!allowed.ok) return allowed;
  const denied = normalizeHostList(raw.deniedHosts, "deniedHosts");
  if (!denied.ok) return denied;

  const allowOutbound = raw.allowOutbound ?? true;
  const allowPrivate = raw.allowPrivate ?? false;
  const allowedHosts = allowed.value ?? [];
  const deniedHosts = denied.value ?? [];

  return {
    ok: true,
    value: {
      allowOutbound,
      allowPrivate,
      ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
      ...(deniedHosts.length > 0 ? { deniedHosts } : {}),
    },
  };
}

/** Read a stored reasoning strategy from `cortex_agents.config`. */
export function readStoredStrategy(config: Record<string, unknown>): AutonomicStrategy | null {
  const s = asOptionalString(config.strategy);
  return s && STRATEGY_SET.has(s) ? (s as AutonomicStrategy) : null;
}

/** Read a stored model tier profile from `cortex_agents.config`. */
export function readStoredTierProfile(config: Record<string, unknown>): ModelTier | null {
  const raw = asOptionalString(config.tierProfile)?.toLowerCase();
  return isModelTier(raw) ? raw : null;
}

/** Read a stored `NetworkEgressPolicyOptions` from `cortex_agents.config`. */
export function readStoredEgress(config: Record<string, unknown>): NetworkEgressPolicyOptions | null {
  if (!isRecord(config.egress)) return null;
  const parsed = validateAutonomicEgress(config.egress);
  return parsed.ok && parsed.value ? parsed.value : null;
}

/** Resolve a compact, truthful summary for a `ModelTier` via `resolveTierProfile`. */
export function summarizeTierProfile(tier: ModelTier | null): TierProfileSummary | null {
  if (tier === null) return null;
  const resolved = resolveTierProfile(tier);
  return {
    tier: resolved.tier,
    toolDisclosureMode: resolved.contextEconomy.toolDisclosureMode,
    toolSchemaBudget: resolved.contextEconomy.toolSchemaBudget,
    maxIterations: resolved.contextEconomy.maxIterations,
    toolResultMaxChars: resolved.contextEconomy.toolResultMaxChars,
  };
}
