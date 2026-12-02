/**
 * The snapshot a saved prompt can carry (`cortex_prompts.snapshot_json`): the chat session's agent
 * config as it was when the prompt was saved, and optionally how to run the prompt (`runAs`: a
 * message, a /loop, or a goal). Using the prompt restores the config and starts the loop or goal
 * through the existing chat paths; nothing here is a second config or scheduler model.
 *
 * Security: every snapshot passes {@link cleanSnapshot} before it is stored, so key material never
 * reaches the database whatever the client sent. Properties named like credentials, string values
 * shaped like API keys or bearer tokens, URL userinfo and secret-looking URL query parameters are
 * dropped. A `{{secret.NAME}}` placeholder is a name, not a value, and stays. Everything else
 * (model, tools, workspace paths, additional roots...) is the user's own config and is kept.
 */

import { redactUrlSecrets, SECRET_PARAM } from "./url-secrets.js";

/** Largest stored snapshot (serialized). Chat config is small; a bigger body is a mistake or abuse. */
export const MAX_SNAPSHOT_BYTES = 128 * 1024;
const MAX_DEPTH = 12;

/** Session keys that belong to the session, not to a reusable config. */
const SESSION_KEYS: ReadonlySet<string> = new Set(["boundAgent", "runId", "seedTurns", "name"]);

/** A goal criterion as `POST /sessions/:id/goal` takes it. */
export interface SnapshotGoalCriterion {
  readonly id?: string;
  readonly text: string;
  readonly check: { readonly kind: "rubric" } | { readonly kind: "must-include"; readonly value: string } | { readonly kind: "regex"; readonly pattern: string };
}

/** How using the prompt starts it. Absent or `message` is today's behavior (insert the text). */
export type PromptRunAs =
  | { readonly kind: "message" }
  | {
      readonly kind: "loop";
      /** `loop` = interval (`5m`, `1h`, `1d`); `cron` = five-field cron (the /schedule primitive). */
      readonly scheduleKind: "loop" | "cron";
      readonly spec: string;
      readonly ttlMs?: number;
      readonly maxCostUsd?: number;
    }
  | {
      readonly kind: "goal";
      readonly criteria?: readonly SnapshotGoalCriterion[];
      readonly budget?: { readonly maxSegments?: number; readonly maxCostUsd?: number; readonly maxTokens?: number; readonly maxWallClockMs?: number };
    };

/** The stored snapshot. */
export interface PromptSnapshot {
  readonly config?: Record<string, unknown>;
  /**
   * Top-level config keys that held a credential the sweep dropped, so the stored value is partial.
   * Applying the snapshot keeps the session's current value for these keys instead of replacing it.
   */
  readonly omitted?: readonly string[];
  readonly runAs?: PromptRunAs;
}

/** Result of cleaning a client snapshot. */
export type SnapshotResult =
  | { readonly ok: true; readonly snapshot: PromptSnapshot | null; readonly dropped: readonly string[] }
  | { readonly ok: false; readonly error: string };

const PLACEHOLDER = /^\{\{\s*secret\.[A-Za-z0-9_.-]+\s*\}\}$/;

/** Property names that hold credentials (lower-cased, separators removed). `maxTokens` / `tokenLimit` are not. */
const SECRET_KEY = /(apikey|secret|password|passwd|authorization|credential|bearer|cookie|privatekey|accesskey|(^|[^a-z])token$|(access|auth|refresh|id|bearer|session)token$|[_-]key$)/;

/** Values shaped like provider keys and bearer tokens. */
const SECRET_VALUE =
  /(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|Bearer\s+[A-Za-z0-9._~+/=-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

const normKey = (k: string): string => k.toLowerCase().replace(/[-_\s]/g, "");

function isSecretKey(k: string): boolean {
  const n = normKey(k);
  // `tokens` plural and limits are numbers of tokens, not credentials.
  return SECRET_KEY.test(k.toLowerCase()) || SECRET_KEY.test(n);
}

/** `s` with URL userinfo and credential query parameters removed; the same string when it has none. */
function cleanUrl(s: string): { value: string; changed: boolean } {
  if (!/^https?:\/\//i.test(s)) return { value: s, changed: false };
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { value: s, changed: false };
  }
  let changed = false;
  if (u.username !== "" || u.password !== "") {
    u.username = "";
    u.password = "";
    changed = true;
  }
  for (const name of [...u.searchParams.keys()]) {
    if (SECRET_PARAM.test(name)) {
      u.searchParams.delete(name);
      changed = true;
    }
  }
  const cleaned = changed ? u.toString() : s;
  // A key in the path (`/v1/sk-abc123/mcp`, a webhook's last segment) becomes a placeholder (`url-secrets.ts`).
  const pathed = redactUrlSecrets(cleaned);
  return { value: pathed.value, changed: changed || pathed.redacted };
}

/** Splits a dropped path (`rawConfig.llm.authToken`, `documents[0]`) at its first segment. */
const PATH_SEP = /[.\[ ]/;

const DROP = Symbol("drop");

function walk(v: unknown, path: string, depth: number, dropped: string[]): unknown {
  if (depth > MAX_DEPTH) {
    dropped.push(`${path} (too deep)`);
    return DROP;
  }
  if (typeof v === "string") {
    if (SECRET_VALUE.test(v)) {
      dropped.push(path);
      return DROP;
    }
    const u = cleanUrl(v);
    if (u.changed) dropped.push(`${path} (URL credentials)`);
    return u.value;
  }
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    v.forEach((x, i) => {
      const r = walk(x, `${path}[${i}]`, depth + 1, dropped);
      if (r !== DROP) out.push(r);
    });
    return out;
  }
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const here = path === "" ? k : `${path}.${k}`;
      if (isSecretKey(k) && !(typeof x === "string" && PLACEHOLDER.test(x.trim())) && x !== null && x !== undefined && x !== false && typeof x !== "number" && x !== "") {
        dropped.push(here);
        continue;
      }
      const r = walk(x, here, depth + 1, dropped);
      if (r !== DROP && r !== undefined) out[k] = r;
    }
    return out;
  }
  return v;
}

/**
 * A config safe to store: the session keys removed and every credential dropped. Returns the
 * paths it dropped so the UI can say what was left out. Pure.
 */
export function sanitizeSnapshotConfig(config: Readonly<Record<string, unknown>>): { config: Record<string, unknown>; dropped: string[] } {
  const dropped: string[] = [];
  const base: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) if (!SESSION_KEYS.has(k) && v !== undefined && v !== null) base[k] = v;
  const out = walk(base, "", 0, dropped);
  return { config: out as Record<string, unknown>, dropped };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const posNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
const text = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() !== "" && v.length <= max ? v.trim() : undefined);

function cleanCriteria(v: unknown): SnapshotGoalCriterion[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: SnapshotGoalCriterion[] = [];
  for (const c of v.slice(0, 20)) {
    if (!isObj(c)) continue;
    const t = text(c.text, 500);
    const check = isObj(c.check) ? c.check : {};
    if (!t) continue;
    const id = text(c.id, 100);
    const head = { ...(id ? { id } : {}), text: t };
    if (check.kind === "rubric") out.push({ ...head, check: { kind: "rubric" } });
    else if (check.kind === "must-include" && text(check.value, 500)) out.push({ ...head, check: { kind: "must-include", value: text(check.value, 500)! } });
    else if (check.kind === "regex" && text(check.pattern, 500)) out.push({ ...head, check: { kind: "regex", pattern: text(check.pattern, 500)! } });
  }
  return out.length > 0 ? out : undefined;
}

/** `runAs` from a client or a stored blob into the canonical shape; `undefined` for message / malformed. */
export function cleanRunAs(raw: unknown): PromptRunAs | undefined {
  if (!isObj(raw)) return undefined;
  if (raw.kind === "loop") {
    const spec = text(raw.spec, 100);
    const scheduleKind = raw.scheduleKind === "cron" ? "cron" : "loop";
    if (!spec) return undefined;
    const ttlMs = posNum(raw.ttlMs);
    const maxCostUsd = posNum(raw.maxCostUsd);
    return { kind: "loop", scheduleKind, spec, ...(ttlMs ? { ttlMs } : {}), ...(maxCostUsd ? { maxCostUsd } : {}) };
  }
  if (raw.kind === "goal") {
    const criteria = cleanCriteria(raw.criteria);
    const b = isObj(raw.budget) ? raw.budget : {};
    const budget = {
      ...(posNum(b.maxSegments) ? { maxSegments: Math.floor(posNum(b.maxSegments)!) } : {}),
      ...(posNum(b.maxCostUsd) ? { maxCostUsd: posNum(b.maxCostUsd)! } : {}),
      ...(posNum(b.maxTokens) ? { maxTokens: posNum(b.maxTokens)! } : {}),
      ...(posNum(b.maxWallClockMs) ? { maxWallClockMs: posNum(b.maxWallClockMs)! } : {}),
    };
    return { kind: "goal", ...(criteria ? { criteria } : {}), ...(Object.keys(budget).length > 0 ? { budget } : {}) };
  }
  return undefined;
}

/**
 * Clean a snapshot from a request body (or a stored JSON string). Empty or `message`-only input
 * yields `snapshot: null` (no snapshot). Fails only when the cleaned snapshot exceeds
 * {@link MAX_SNAPSHOT_BYTES}.
 */
export function cleanSnapshot(raw: unknown): SnapshotResult {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return { ok: true, snapshot: null, dropped: [] };
    }
  }
  if (!isObj(v)) return { ok: true, snapshot: null, dropped: [] };
  const swept = isObj(v.config) ? sanitizeSnapshotConfig(v.config) : undefined;
  const config = swept && Object.keys(swept.config).length > 0 ? swept.config : undefined;
  const runAs = cleanRunAs(v.runAs);
  if (!config && !runAs) return { ok: true, snapshot: null, dropped: swept?.dropped ?? [] };
  const prior = Array.isArray(v.omitted) ? v.omitted.filter((k): k is string => typeof k === "string" && k.length <= 100) : [];
  const topKeys = (swept?.dropped ?? []).map((p) => p.split(PATH_SEP)[0] ?? "");
  const omitted = [...new Set([...prior, ...topKeys])].filter((k) => k !== "").slice(0, 100);
  const snapshot: PromptSnapshot = { ...(config ? { config } : {}), ...(omitted.length > 0 && config ? { omitted } : {}), ...(runAs ? { runAs } : {}) };
  const size = JSON.stringify(snapshot).length;
  if (size > MAX_SNAPSHOT_BYTES) {
    return { ok: false, error: `Snapshot is too large (${Math.ceil(size / 1024)} KB, limit ${MAX_SNAPSHOT_BYTES / 1024} KB)` };
  }
  return { ok: true, snapshot, dropped: swept?.dropped ?? [] };
}
