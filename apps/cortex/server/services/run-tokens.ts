/**
 * Scoped access tokens for the typed ops HTTP API (`/api/ops`, `api/ops.ts`).
 *
 * Two kinds of credential reach the ops router:
 * - **operator** tokens (the user token file `<data dir>/token`, `CORTEX_TOKEN`, the browser
 *   `cortex_token` cookie) hold every scope, `destructive` included;
 * - **run** tokens, minted per run from its tool posture and handed to that run's shell as
 *   `CORTEX_RUN_TOKEN`. They are short-lived, held only in memory, and never hold `destructive`:
 *   a destructive op stays behind the approval gate (the router answers `approval_required`).
 *
 * Scope narrows monotonically: {@link RunTokenService.mintChild} grants the intersection of the
 * parent's scopes and the request, so a child never widens its parent. Revoking a token (or its
 * run) invalidates its children too. Every mint and every refusal is reported to the `onFact`
 * sink (default: the Cortex log) so the decision can be replayed; secrets never appear in facts.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cortexLog } from "../cortex-log.js";
import { tokensEqual } from "../request-guard.js";
import type { CortexOpEffect } from "../ops/types.js";
import { errorMessage, notPrivateReason } from "./private-path.js";
import type { ToolPosture } from "./tool-posture.js";

/** A capability a token can hold; one per op `effect`. */
export type OpScope = "read" | "write" | "destructive";

/** Every scope, held by operator tokens only. */
export const OPERATOR_SCOPES: readonly OpScope[] = ["read", "write", "destructive"];

/** Default lifetime of a run token (ms). */
export const RUN_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;

/** The scope an op of this effect needs (one to one). */
export const scopeForEffect = (effect: CortexOpEffect): OpScope => effect;

/**
 * Scopes a run's token holds, from its tool posture: `read-only` is strictly
 * `["read"]`; `require-approval`, `edits-only`, `auto`, `answer-for-me`, and
 * `explicit` hold `["read", "write"]` (with approval gating where required).
 * Never `destructive`.
 */
export function scopesForPosture(posture: ToolPosture): readonly OpScope[] {
  return posture === "read-only" ? ["read"] : ["read", "write"];
}

/** The environment a run's shell needs to call the ops API. */
export function runTokenEnv(token: string, cortexUrl: string): Readonly<Record<"CORTEX_RUN_TOKEN" | "CORTEX_URL", string>> {
  return { CORTEX_RUN_TOKEN: token, CORTEX_URL: cortexUrl };
}

/** What an authenticated token may do. `id` is a public handle (never the secret). */
export interface TokenGrant {
  readonly kind: "run" | "operator";
  readonly id: string;
  readonly scopes: readonly OpScope[];
  readonly runId?: string;
  /** Bot the holder acts as (peer message sender). Set at mint from server records; unset for operators and non-Bot runs. */
  readonly botId?: string;
}

/** A replayable fact about token use; carries ids and scopes, never a token. */
export type RunTokenFact =
  | { readonly kind: "token_minted"; readonly tokenId: string; readonly runId?: string; readonly botId?: string; readonly scopes: readonly OpScope[]; readonly parentId?: string }
  | { readonly kind: "scope_denied"; readonly tokenId: string; readonly opId: string; readonly required: OpScope; readonly scopes: readonly OpScope[] }
  | { readonly kind: "approval_required"; readonly tokenId: string; readonly opId: string };

/** Options for {@link createRunTokenService}. */
export interface RunTokenServiceOptions {
  /** Operator credentials accepted besides run tokens (user token file, `CORTEX_TOKEN`); read on every call. */
  readonly operatorTokens?: () => readonly string[];
  /** Clock in ms (injectable for expiry tests). */
  readonly now?: () => number;
  /** Run token lifetime in ms. */
  readonly ttlMs?: number;
  /** Receives every {@link RunTokenFact}. Default: the Cortex log. */
  readonly onFact?: (fact: RunTokenFact) => void;
}

/** In-memory run token store and verifier. */
export interface RunTokenService {
  /** Mint a run token whose scopes follow `posture`, bound to `botId` when the run is a Bot's. Returns the secret once. */
  readonly mint: (input: {
    readonly runId: string;
    readonly posture: ToolPosture;
    readonly botId?: string;
  }) => { readonly token: string; readonly grant: TokenGrant };
  /** Mint a child holding at most the parent's scopes (and never `destructive` for a run child) and the parent's Bot binding; `undefined` for an unknown, revoked or expired parent. */
  readonly mintChildToken: (
    parentToken: string,
    requestedScopes: readonly OpScope[],
  ) => { readonly token: string; readonly grant: TokenGrant } | undefined;
  /** Grant of a presented token, or `undefined` (unknown, revoked, expired, or a parent was revoked). */
  readonly authenticate: (token: string) => TokenGrant | undefined;
  /** Invalidate one token and its children. */
  readonly revoke: (token: string) => void;
  /** Invalidate every token minted for a run and their children. */
  readonly revokeRun: (runId: string) => void;
  /** Report a fact to the sink (and the {@link RunTokenService.recent} buffer). */
  readonly record: (fact: RunTokenFact) => void;
  /** The last {@link RECENT_FACTS} facts, oldest first (diagnostics and tests). */
  readonly recent: () => readonly RunTokenFact[];
}

/** How many facts {@link RunTokenService.recent} keeps. */
export const RECENT_FACTS = 200;

interface Entry {
  readonly grant: TokenGrant;
  readonly expiresAt: number;
  readonly parentKey?: string;
}

const digestOf = (token: string): string => createHash("sha256").update(token).digest("hex");

const defaultSink = (fact: RunTokenFact): void => {
  cortexLog("info", "ops-token", JSON.stringify(fact));
};

/**
 * Create the token service. Run tokens are looked up by their SHA-256 digest (the secret itself is
 * never stored); operator tokens are compared in constant time with `tokensEqual`.
 */
export function createRunTokenService(options: RunTokenServiceOptions = {}): RunTokenService {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? RUN_TOKEN_TTL_MS;
  const out = options.onFact ?? defaultSink;
  const facts: RunTokenFact[] = [];
  const sink = (fact: RunTokenFact): void => {
    facts.push(fact);
    if (facts.length > RECENT_FACTS) facts.shift();
    out(fact);
  };
  const entries = new Map<string, Entry>();

  const live = (key: string): Entry | undefined => {
    const e = entries.get(key);
    if (e === undefined) return undefined;
    if (now() >= e.expiresAt) {
      entries.delete(key);
      return undefined;
    }
    if (e.parentKey !== undefined && live(e.parentKey) === undefined) {
      entries.delete(key);
      return undefined;
    }
    return e;
  };

  const operatorGrant = (token: string): TokenGrant | undefined => {
    for (const op of options.operatorTokens?.() ?? []) {
      if (op !== "" && tokensEqual(token, op)) return { kind: "operator", id: `op-${digestOf(op).slice(0, 8)}`, scopes: OPERATOR_SCOPES };
    }
    return undefined;
  };

  const authenticate = (token: string): TokenGrant | undefined => live(digestOf(token))?.grant ?? operatorGrant(token);

  const insert = (grant: Omit<TokenGrant, "id">, expiresAt: number, parentKey: string | undefined, parentId: string | undefined) => {
    const token = `cortex_run_${randomBytes(32).toString("base64url")}`;
    const key = digestOf(token);
    const full: TokenGrant = { ...grant, id: `run-${key.slice(0, 8)}` };
    entries.set(key, { grant: full, expiresAt, ...(parentKey !== undefined ? { parentKey } : {}) });
    sink({
      kind: "token_minted",
      tokenId: full.id,
      ...(full.runId !== undefined ? { runId: full.runId } : {}),
      ...(full.botId !== undefined ? { botId: full.botId } : {}),
      scopes: full.scopes,
      ...(parentId !== undefined ? { parentId } : {}),
    });
    return { token, grant: full };
  };

  return {
    mint: ({ runId, posture, botId }) =>
      insert(
        { kind: "run", scopes: scopesForPosture(posture), runId, ...(botId !== undefined ? { botId } : {}) },
        now() + ttlMs,
        undefined,
        undefined,
      ),
    mintChildToken: (parentToken, requestedScopes) => {
      const parentKey = digestOf(parentToken);
      const parentRun = live(parentKey);
      const parent = parentRun?.grant ?? operatorGrant(parentToken);
      if (parent === undefined) return undefined;
      // A run token never holds destructive, even when an operator parent could delegate it.
      const scopes = parent.scopes.filter((s) => requestedScopes.includes(s) && s !== "destructive");
      return insert(
        {
          kind: "run",
          scopes,
          ...(parent.runId !== undefined ? { runId: parent.runId } : {}),
          ...(parent.botId !== undefined ? { botId: parent.botId } : {}),
        },
        Math.min(now() + ttlMs, parentRun?.expiresAt ?? Number.POSITIVE_INFINITY),
        parentRun !== undefined ? parentKey : undefined,
        parent.id,
      );
    },
    authenticate,
    revoke: (token) => {
      entries.delete(digestOf(token));
    },
    revokeRun: (runId) => {
      for (const [key, e] of entries) if (e.grant.runId === runId) entries.delete(key);
    },
    record: sink,
    recent: () => [...facts],
  };
}

/** The user token file name inside the Cortex data dir. */
export const USER_TOKEN_FILE = "token";

/** Result of {@link ensureUserTokenFile}. */
export type UserTokenFile =
  | { readonly ok: true; readonly path: string; readonly token: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Create or reuse `<dataDir>/token` (mode 0600). A symlink, a file owned by someone else or one
 * that cannot be made private is refused (`ok: false`): the file is then not an accepted credential.
 */
export function ensureUserTokenFile(dataDir: string): UserTokenFile {
  const path = join(dataDir, USER_TOKEN_FILE);
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (!existsSync(path)) writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(path, 0o600);
    const bad = notPrivateReason(path);
    if (bad !== undefined) return { ok: false, reason: bad };
    const token = readFileSync(path, "utf8").trim();
    if (token === "") {
      writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
      return { ok: true, path, token: readFileSync(path, "utf8").trim() };
    }
    return { ok: true, path, token };
  } catch (e) {
    return { ok: false, reason: `${path}: ${errorMessage(e)}` };
  }
}
