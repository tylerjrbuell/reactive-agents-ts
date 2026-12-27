/**
 * `rax trust list|add|revoke|suggest` — manage scoped TrustGrants and mine
 * safe grant suggestions from recent RunLedger / JSONL trace history.
 *
 * When Cortex is reachable with a valid token (and `--local` / `--store` is
 * not passed), `list`, `add`, and `revoke` route through Cortex `/api/ops`
 * (`trust.list`, `trust.grant`, `trust.revoke`) so the CLI and Cortex share
 * one store. Otherwise they use the local JSON-backed `TrustGrantStore`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import {
  HOME_FOLDER_TRUST_NOTICE,
  WORKSPACE_TRUST_OWNER,
  WORKSPACE_TRUST_TARGET,
  canonicalizeWorkspaceRoot,
  grantWorkspaceTrust,
  isHomeDirectoryPath,
  listTrustedWorkspaces,
  revokeWorkspaceTrust,
  validateTrustTarget,
  type TrustEffectCeiling,
  type TrustGrant,
  type TrustGrantId,
  type TrustScope,
} from "@reactive-agents/core";
import { classifyShellCommand } from "@reactive-agents/tools";
import { box, fail, kv, muted, section, success } from "../ui.js";
import type { CortexOpsIo } from "./cortex-ops.js";
import { splitRouteFlags, tryCortexOp } from "./cortex-route.js";
import {
  createFileBackedTrustGrantStore,
  resolveTrustStorePath,
} from "./trust-store-local.js";

/** Help text for `rax trust`. */
export const HELP_TRUST = `
  Usage: rax trust <subcommand> [options]

  Manage scoped TrustGrants (session, bot, workspace, global) and mine safe
  grant suggestions from recent runs.

  Subcommands:
    list                List active TrustGrants
    add <target>        Validate and add a scoped TrustGrant
    revoke <id>         Revoke a TrustGrant by id
    suggest             Mine recent traces/ledgers for safe recurring calls
    workspace <action>  Manage trusted workspaces (list | add [path] | revoke <path|id>)

  Options (common):
    --scope <scope>     session | bot | workspace | global (default: workspace for add)
    --workspace <path>  Workspace root for workspace-scoped grants (default: cwd)
    --ttl <duration>    Grant TTL, e.g. 30m, 24h, 7d (add)
    --max-calls <n>     Maximum calls allowed by the grant (add)
    --max-cost <n>      Maximum cumulative USD cost (add)
    --ceiling <effect>  Max effect ceiling: read | write (add)
    --owner <id>        Scope owner id (default: cli)
    --reason <text>     Rationale for creating or revoking a grant
    --include-expired   Include expired/exhausted grants (list)
    --include-revoked   Include revoked grants (list)
    --dir <path>        Directory of JSONL traces/ledgers to scan (suggest)
    --trace <path>      Single JSONL trace or ledger file to scan (suggest)
    --min-count <n>     Minimum occurrences to suggest a grant (default: 2)
    --limit <n>         Maximum suggestions to return (default: 10)
    --store <path>      Local trust grants JSON file path (forces local mode)
    --local             Skip Cortex and use local store directly
    --url <url>         Cortex base URL override
    --json              Output machine-readable JSON
    --help, -h          Show this help

  Example:
    rax trust add "shell:bun test" --scope workspace --ttl 24h --max-calls 50
    rax trust add "mcp:docs:search" --scope workspace --ceiling read
    rax trust list --scope workspace
    rax trust revoke 01J...
    rax trust suggest --dir .reactive-agents/traces --limit 5
    rax trust workspace list
    rax trust workspace add .
    rax trust workspace revoke /path/to/repo
`.trimEnd();

const VALID_SCOPES: ReadonlySet<string> = new Set([
  "session",
  "bot",
  "workspace",
  "global",
]);

const VALID_CEILINGS: ReadonlySet<string> = new Set(["read", "write"]);

/** Parse a human-readable TTL string (`30m`, `24h`, `7d`, `90s`, `5000ms`) into milliseconds. */
export function parseTtlDuration(raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(trimmed);
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const unit = match[2]!;
  switch (unit) {
    case "ms":
      return Math.round(amount);
    case "s":
      return Math.round(amount * 1_000);
    case "m":
      return Math.round(amount * 60_000);
    case "h":
      return Math.round(amount * 3_600_000);
    case "d":
      return Math.round(amount * 86_400_000);
    default:
      return undefined;
  }
}

/** One suggested TrustGrant mined from trace/ledger history. */
export interface TrustSuggestion {
  readonly target: string;
  readonly kind: "shell" | "mcp" | "tool";
  readonly count: number;
  readonly approvedCount: number;
  readonly recommendedScope: TrustScope;
  readonly recommendedTtl: string;
  readonly command: string;
  readonly rationale: string;
}

/** Options for {@link mineTrustSuggestions}. */
export interface TrustSuggestOptions {
  readonly tracePaths?: readonly string[];
  readonly dirPaths?: readonly string[];
  readonly minCount?: number;
  readonly limit?: number;
  readonly scope?: TrustScope;
  readonly workspaceRoot?: string;
}

interface CandidateBucket {
  readonly target: string;
  readonly kind: "shell" | "mcp" | "tool";
  count: number;
  approvedCount: number;
  rationale: string;
}

const SAFE_SHELL_SUBCOMMAND_PROGRAMS: ReadonlySet<string> = new Set([
  "bun",
  "npm",
  "pnpm",
  "yarn",
  "git",
  "gh",
  "cargo",
  "go",
  "pytest",
  "vitest",
  "jest",
  "tsc",
  "eslint",
  "prettier",
  "biome",
  "ruff",
  "mypy",
]);

function extractSafeShellCandidate(
  command: string,
  workspaceRoot?: string,
): { readonly target: string; readonly rationale: string } | undefined {
  const trimmed = command.trim();
  if (trimmed.length === 0) return undefined;
  // Never suggest a rule from a compound shell command (&&, ||, ;, |, newlines, redirects).
  if (/[;&|`><\n\r]|\$\(/.test(trimmed)) return undefined;

  const classified = classifyShellCommand(trimmed, {
    ...(workspaceRoot ? { workspaceRoots: [workspaceRoot] } : {}),
  });
  if (classified.effect === "destructive") return undefined;

  const tokens = trimmed.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length < 2) return undefined;

  const prog = tokens[0]!.replace(/^.*\//, "");
  const sub = tokens[1]!;
  // Reject flags as subcommands (e.g. `bun -e`, `node -p`, `python3 -c`).
  if (sub.startsWith("-")) return undefined;

  // Build candidate `shell:<prog> <sub>` (or 3 tokens for `gh pr view`, `npm run test`).
  let candidatePrefix = `${prog} ${sub}`;
  if (
    tokens.length >= 3 &&
    !tokens[2]!.startsWith("-") &&
    ((prog === "gh" && (sub === "pr" || sub === "issue" || sub === "run")) ||
      ((prog === "npm" || prog === "pnpm" || prog === "yarn" || prog === "bun") && sub === "run"))
  ) {
    candidatePrefix = `${prog} ${sub} ${tokens[2]!}`;
  }

  const target = `shell:${candidatePrefix}`;
  const validated = validateTrustTarget(target);
  if (!validated.ok) return undefined;

  // Only suggest known safe subcommand runners or commands classified as read/write.
  if (
    classified.effect !== "read" &&
    classified.effect !== "write" &&
    !SAFE_SHELL_SUBCOMMAND_PROGRAMS.has(prog)
  ) {
    return undefined;
  }

  return {
    target: validated.parsed.canonical,
    rationale: `Recurring safe shell command prefix "${candidatePrefix}"`,
  };
}

function extractSafeMcpCandidate(
  toolName: string,
  destructiveHint?: boolean,
): { readonly target: string; readonly rationale: string } | undefined {
  if (destructiveHint === true) return undefined;
  const slashIdx = toolName.indexOf("/");
  if (slashIdx <= 0) return undefined;
  const server = toolName.slice(0, slashIdx);
  const tool = toolName.slice(slashIdx + 1);
  if (/(delete|remove|drop|destroy|purge|wipe|reset|force)/i.test(tool)) {
    return undefined;
  }
  const target = `mcp:${server}:${tool}`;
  const validated = validateTrustTarget(target);
  if (!validated.ok) return undefined;
  return {
    target: validated.parsed.canonical,
    rationale: `Recurring non-destructive MCP tool "${server}/${tool}"`,
  };
}

function collectJsonlFiles(dirPath: string): string[] {
  if (!existsSync(dirPath)) return [];
  const results: string[] = [];
  try {
    for (const entry of readdirSync(dirPath)) {
      const full = join(dirPath, entry);
      try {
        const st = statSync(full);
        if (st.isFile() && (entry.endsWith(".jsonl") || entry.endsWith(".json"))) {
          results.push(full);
        }
      } catch {
        // skip unreadable entries
      }
    }
  } catch {
    // skip unreadable directory
  }
  return results;
}

interface ParsedRecord {
  readonly toolName?: string;
  readonly args?: Record<string, unknown>;
  readonly approved: boolean;
  readonly refused: boolean;
  readonly destructiveHint?: boolean;
}

function parseEventRecords(rawText: string): readonly ParsedRecord[] {
  const out: ParsedRecord[] = [];
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return out;

  const lines = trimmed.startsWith("[")
    ? (() => {
        try {
          const arr: unknown = JSON.parse(trimmed);
          return Array.isArray(arr) ? arr : [];
        } catch {
          return [];
        }
      })()
    : trimmed.split("\n").map((line) => {
        const t = line.trim();
        if (t.length === 0) return undefined;
        try {
          return JSON.parse(t) as unknown;
        } catch {
          return undefined;
        }
      });

  for (const item of lines) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const kind = typeof rec.kind === "string" ? rec.kind : typeof rec._tag === "string" ? rec._tag : "";

    // Support RunLedger entries (`tool-invocation`, `approval-granted`, `grant-created`)
    // and trace JSONL events (`tool-call`, `approval-granted`, `ToolCallStarted`).
    if (
      kind === "tool-invocation" ||
      kind === "tool-call" ||
      kind === "approval-granted" ||
      kind === "ApprovalGranted" ||
      kind === "ToolCallStarted"
    ) {
      const toolName =
        typeof rec.toolName === "string"
          ? rec.toolName
          : typeof rec.tool === "string"
            ? rec.tool
            : undefined;
      if (!toolName) continue;
      const args =
        rec.args !== null && typeof rec.args === "object" && !Array.isArray(rec.args)
          ? (rec.args as Record<string, unknown>)
          : rec.arguments !== null &&
              typeof rec.arguments === "object" &&
              !Array.isArray(rec.arguments)
            ? (rec.arguments as Record<string, unknown>)
            : undefined;
      const annotations =
        rec.annotations !== null && typeof rec.annotations === "object"
          ? (rec.annotations as Record<string, unknown>)
          : undefined;
      out.push({
        toolName,
        args,
        approved: kind === "approval-granted" || kind === "ApprovalGranted" || rec.approved === true,
        refused: rec.refused === true || rec.denied === true,
        destructiveHint: annotations?.destructiveHint === true || rec.effect === "destructive",
      });
    }
  }
  return out;
}

/**
 * Mine recent RunLedger / JSONL trace files for repeatedly approved or safe
 * tool calls and return concrete, schema-validated `rax trust add` suggestions.
 */
export function mineTrustSuggestions(
  opts: TrustSuggestOptions = {},
): readonly TrustSuggestion[] {
  const minCount = opts.minCount ?? 2;
  const limit = opts.limit ?? 10;
  const scope: TrustScope = opts.scope ?? "workspace";
  const ttl = "24h";

  const files = new Set<string>();
  for (const p of opts.tracePaths ?? []) {
    if (existsSync(p)) files.add(resolve(p));
  }
  const dirs =
    opts.dirPaths && opts.dirPaths.length > 0
      ? opts.dirPaths
      : opts.tracePaths && opts.tracePaths.length > 0
        ? []
        : [
            resolve(process.cwd(), ".reactive-agents", "traces"),
            resolve(process.cwd(), ".reactive-agents", "runs"),
          ];
  for (const d of dirs) {
    for (const f of collectJsonlFiles(d)) {
      files.add(f);
    }
  }

  const buckets = new Map<string, CandidateBucket>();

  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const rec of parseEventRecords(text)) {
      if (rec.refused || !rec.toolName) continue;

      let candidate: { readonly target: string; readonly rationale: string } | undefined;
      let kind: "shell" | "mcp" | "tool" = "tool";

      if (rec.toolName === "shell-execute" || rec.toolName === "shell") {
        const cmd = typeof rec.args?.command === "string" ? rec.args.command : "";
        candidate = extractSafeShellCandidate(cmd, opts.workspaceRoot);
        kind = "shell";
      } else if (rec.toolName.includes("/")) {
        candidate = extractSafeMcpCandidate(rec.toolName, rec.destructiveHint);
        kind = "mcp";
      }

      if (!candidate) continue;
      const existing = buckets.get(candidate.target);
      if (existing) {
        existing.count += 1;
        if (rec.approved) existing.approvedCount += 1;
      } else {
        buckets.set(candidate.target, {
          target: candidate.target,
          kind,
          count: 1,
          approvedCount: rec.approved ? 1 : 0,
          rationale: candidate.rationale,
        });
      }
    }
  }

  return [...buckets.values()]
    .filter((b) => b.count >= minCount)
    .sort((a, b) => b.approvedCount - a.approvedCount || b.count - a.count || a.target.localeCompare(b.target))
    .slice(0, limit)
    .map((b) => ({
      target: b.target,
      kind: b.kind,
      count: b.count,
      approvedCount: b.approvedCount,
      recommendedScope: scope,
      recommendedTtl: ttl,
      command: `rax trust add "${b.target}" --scope ${scope} --ttl ${ttl}`,
      rationale: `${b.rationale} (seen ${b.count}x${b.approvedCount > 0 ? `, approved ${b.approvedCount}x` : ""})`,
    }));
}

function formatGrantRow(g: TrustGrant): string {
  const status = g.revokedAt !== undefined
    ? "revoked"
    : g.expiresAt !== undefined && g.expiresAt <= Date.now()
      ? "expired"
      : g.maxCalls !== undefined && g.callsUsed >= g.maxCalls
        ? "exhausted"
        : "active";
  const caps: string[] = [];
  if (g.maxCalls !== undefined) caps.push(`calls ${g.callsUsed}/${g.maxCalls}`);
  if (g.maxCost !== undefined) caps.push(`cost $${g.costUsed.toFixed(4)}/$${g.maxCost}`);
  if (g.expiresAt !== undefined) caps.push(`expires ${new Date(g.expiresAt).toISOString()}`);
  const meta = caps.length > 0 ? ` (${caps.join(", ")})` : "";
  return `  ${g.id}  [${g.scope}]  ${g.target}  <${status}>${meta}`;
}

/** CLI entry point for `rax trust <list|add|revoke|suggest> [options]`. */
export async function runTrust(
  args: string[],
  io: CortexOpsIo = {},
): Promise<number> {
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));

  const { local, rest } = splitRouteFlags(args);
  if (
    rest.length === 0 ||
    rest[0] === "--help" ||
    rest[0] === "-h" ||
    rest[0] === "help"
  ) {
    box(HELP_TRUST, { title: " rax trust " });
    return 0;
  }

  const subcommand = rest[0]!;
  const subArgs = rest.slice(1);
  if (subArgs.includes("--help") || subArgs.includes("-h")) {
    box(HELP_TRUST, { title: ` rax trust ${subcommand} ` });
    return 0;
  }

  const env = io.env ?? process.env;
  const homeDir = io.homeDir ?? homedir();

  switch (subcommand) {
    case "list": {
      let scopeRaw: string | undefined;
      let storeFlag: string | undefined;
      let includeExpired = false;
      let includeRevoked = false;
      let json = false;

      for (let i = 0; i < subArgs.length; i++) {
        const token = subArgs[i]!;
        if (token === "--json") json = true;
        else if (token === "--include-expired") includeExpired = true;
        else if (token === "--include-revoked") includeRevoked = true;
        else if (token === "--scope" && subArgs[i + 1] !== undefined) scopeRaw = subArgs[++i];
        else if (token.startsWith("--scope=")) scopeRaw = token.slice("--scope=".length);
        else if (token === "--store" && subArgs[i + 1] !== undefined) storeFlag = subArgs[++i];
        else if (token.startsWith("--store=")) storeFlag = token.slice("--store=".length);
        else if (token.startsWith("-")) {
          stderr(fail(`Unknown option: "${token}".`));
          return 2;
        }
      }

      if (scopeRaw !== undefined && !VALID_SCOPES.has(scopeRaw)) {
        stderr(fail(`Invalid --scope "${scopeRaw}". Valid scopes: session, bot, workspace, global.`));
        return 2;
      }
      const scope = scopeRaw as TrustScope | undefined;

      if (!local && storeFlag === undefined) {
        const payload: Record<string, unknown> = {
          ...(scope !== undefined ? { scope } : {}),
          ...(includeExpired ? { includeExpired: true } : {}),
          ...(includeRevoked ? { includeRevoked: true } : {}),
        };
        const code = await tryCortexOp("trust.list", payload, args, io);
        if (code !== undefined) return code;
      }

      const storePath = resolveTrustStorePath(storeFlag, env, homeDir);
      const store = await Effect.runPromise(createFileBackedTrustGrantStore(storePath));
      const grants = await Effect.runPromise(
        store.list({
          ...(scope !== undefined ? { scope } : {}),
          includeExpired,
          includeRevoked,
        }),
      );

      if (json) {
        stdout(JSON.stringify({ grants, count: grants.length }, null, 2));
      } else if (grants.length === 0) {
        stdout(muted("No matching TrustGrants found."));
      } else {
        stdout(section(`TrustGrants (${grants.length})`));
        for (const g of grants) stdout(formatGrantRow(g));
      }
      return 0;
    }

    case "add": {
      let target: string | undefined;
      let scopeRaw: string | undefined;
      let ownerId = "cli";
      let ttlRaw: string | undefined;
      let maxCallsRaw: string | undefined;
      let maxCostRaw: string | undefined;
      let workspaceRaw: string | undefined;
      let ceilingRaw: string | undefined;
      let reason: string | undefined;
      let storeFlag: string | undefined;
      let json = false;

      for (let i = 0; i < subArgs.length; i++) {
        const token = subArgs[i]!;
        if (token === "--json") json = true;
        else if (token === "--scope" && subArgs[i + 1] !== undefined) scopeRaw = subArgs[++i];
        else if (token.startsWith("--scope=")) scopeRaw = token.slice("--scope=".length);
        else if (token === "--owner" && subArgs[i + 1] !== undefined) ownerId = subArgs[++i]!;
        else if (token.startsWith("--owner=")) ownerId = token.slice("--owner=".length);
        else if (token === "--ttl" && subArgs[i + 1] !== undefined) ttlRaw = subArgs[++i];
        else if (token.startsWith("--ttl=")) ttlRaw = token.slice("--ttl=".length);
        else if (token === "--max-calls" && subArgs[i + 1] !== undefined) maxCallsRaw = subArgs[++i];
        else if (token.startsWith("--max-calls=")) maxCallsRaw = token.slice("--max-calls=".length);
        else if (token === "--max-cost" && subArgs[i + 1] !== undefined) maxCostRaw = subArgs[++i];
        else if (token.startsWith("--max-cost=")) maxCostRaw = token.slice("--max-cost=".length);
        else if (token === "--workspace" && subArgs[i + 1] !== undefined) workspaceRaw = subArgs[++i];
        else if (token.startsWith("--workspace=")) workspaceRaw = token.slice("--workspace=".length);
        else if (token === "--ceiling" && subArgs[i + 1] !== undefined) ceilingRaw = subArgs[++i];
        else if (token.startsWith("--ceiling=")) ceilingRaw = token.slice("--ceiling=".length);
        else if (token === "--reason" && subArgs[i + 1] !== undefined) reason = subArgs[++i];
        else if (token.startsWith("--reason=")) reason = token.slice("--reason=".length);
        else if (token === "--store" && subArgs[i + 1] !== undefined) storeFlag = subArgs[++i];
        else if (token.startsWith("--store=")) storeFlag = token.slice("--store=".length);
        else if (token.startsWith("-")) {
          stderr(fail(`Unknown option: "${token}".`));
          return 2;
        } else if (target === undefined) {
          target = token;
        } else {
          stderr(fail(`Unexpected positional argument: "${token}".`));
          return 2;
        }
      }

      if (!target) {
        stderr(fail("Missing required <target> argument. Usage: rax trust add <target> [options]"));
        return 2;
      }

      // Validate TrustTarget via @reactive-agents/core schema before any I/O.
      const validated = validateTrustTarget(target);
      if (!validated.ok) {
        stderr(fail(`Invalid trust target "${target}": ${validated.reason}`));
        stderr(
          muted(
            'Examples: "shell:bun test", "shell:git status", "mcp:docs:search", "path:file-write:src/**", "tool:web-search"',
          ),
        );
        return 2;
      }

      const scope: TrustScope = (scopeRaw ?? "workspace") as TrustScope;
      if (!VALID_SCOPES.has(scope)) {
        stderr(fail(`Invalid --scope "${scopeRaw}". Valid scopes: session, bot, workspace, global.`));
        return 2;
      }

      let ttlMs: number | undefined;
      if (ttlRaw !== undefined) {
        ttlMs = parseTtlDuration(ttlRaw);
        if (ttlMs === undefined) {
          stderr(fail(`Invalid --ttl "${ttlRaw}". Expected a duration like 30m, 24h, or 7d.`));
          return 2;
        }
      }

      let maxCalls: number | undefined;
      if (maxCallsRaw !== undefined) {
        const parsed = Number(maxCallsRaw);
        if (!Number.isInteger(parsed) || parsed < 1) {
          stderr(fail(`Invalid --max-calls "${maxCallsRaw}". Expected a positive integer.`));
          return 2;
        }
        maxCalls = parsed;
      }

      let maxCost: number | undefined;
      if (maxCostRaw !== undefined) {
        const parsed = Number(maxCostRaw);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          stderr(fail(`Invalid --max-cost "${maxCostRaw}". Expected a positive number.`));
          return 2;
        }
        maxCost = parsed;
      }

      let effectCeiling: TrustEffectCeiling | undefined;
      if (ceilingRaw !== undefined) {
        if (!VALID_CEILINGS.has(ceilingRaw)) {
          stderr(fail(`Invalid --ceiling "${ceilingRaw}". Valid ceilings: read, write.`));
          return 2;
        }
        effectCeiling = ceilingRaw as TrustEffectCeiling;
      }

      const workspaceRoot =
        scope === "workspace" || workspaceRaw !== undefined
          ? canonicalizeWorkspaceRoot(resolve(workspaceRaw ?? process.cwd()))
          : undefined;

      if (!local && storeFlag === undefined) {
        const payload: Record<string, unknown> = {
          target: validated.parsed.canonical,
          scope,
          scopeOwnerId: ownerId,
          ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
          ...(ttlMs !== undefined ? { ttlMs } : {}),
          ...(maxCalls !== undefined ? { maxCalls } : {}),
          ...(maxCost !== undefined ? { maxCost } : {}),
          ...(effectCeiling !== undefined ? { effectCeiling } : {}),
          ...(reason !== undefined ? { reason } : {}),
        };
        const code = await tryCortexOp("trust.grant", payload, args, io);
        if (code !== undefined) return code;
      }

      const storePath = resolveTrustStorePath(storeFlag, env, homeDir);
      const store = await Effect.runPromise(createFileBackedTrustGrantStore(storePath));
      const outcome = await Effect.runPromise(
        Effect.either(
          store.upsert({
            target: validated.parsed.canonical,
            scope,
            scopeOwnerId: ownerId,
            ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
            ...(ttlMs !== undefined ? { ttlMs } : {}),
            ...(maxCalls !== undefined ? { maxCalls } : {}),
            ...(maxCost !== undefined ? { maxCost } : {}),
            ...(effectCeiling !== undefined ? { effectCeiling } : {}),
            ...(reason !== undefined ? { reason } : {}),
          }),
        ),
      );

      if (outcome._tag === "Left") {
        stderr(fail(`Failed to add TrustGrant: ${outcome.left.message}`));
        return 2;
      }

      const grant = outcome.right;
      if (json) {
        stdout(JSON.stringify(grant, null, 2));
      } else {
        stdout(success(`Added TrustGrant ${grant.id}`));
        stdout(kv("Target", grant.target));
        stdout(kv("Scope", grant.scope));
        if (grant.workspaceRoot) stdout(kv("Workspace", grant.workspaceRoot));
        if (grant.expiresAt !== undefined) {
          stdout(kv("Expires", new Date(grant.expiresAt).toISOString()));
        }
        if (grant.maxCalls !== undefined) stdout(kv("Max Calls", String(grant.maxCalls)));
      }
      return 0;
    }

    case "revoke": {
      let id: string | undefined;
      let reason: string | undefined;
      let storeFlag: string | undefined;
      let json = false;

      for (let i = 0; i < subArgs.length; i++) {
        const token = subArgs[i]!;
        if (token === "--json") json = true;
        else if (token === "--reason" && subArgs[i + 1] !== undefined) reason = subArgs[++i];
        else if (token.startsWith("--reason=")) reason = token.slice("--reason=".length);
        else if (token === "--store" && subArgs[i + 1] !== undefined) storeFlag = subArgs[++i];
        else if (token.startsWith("--store=")) storeFlag = token.slice("--store=".length);
        else if (token.startsWith("-")) {
          stderr(fail(`Unknown option: "${token}".`));
          return 2;
        } else if (id === undefined) {
          id = token;
        } else {
          stderr(fail(`Unexpected positional argument: "${token}".`));
          return 2;
        }
      }

      if (!id) {
        stderr(fail("Missing required <id> argument. Usage: rax trust revoke <id>"));
        return 2;
      }

      if (!local && storeFlag === undefined) {
        const payload: Record<string, unknown> = {
          id,
          ...(reason !== undefined ? { reason } : {}),
        };
        const code = await tryCortexOp("trust.revoke", payload, args, io);
        if (code !== undefined) return code;
      }

      const storePath = resolveTrustStorePath(storeFlag, env, homeDir);
      const store = await Effect.runPromise(createFileBackedTrustGrantStore(storePath));
      const outcome = await Effect.runPromise(
        Effect.either(store.revoke(id as TrustGrantId, reason)),
      );
      if (outcome._tag === "Left") {
        stderr(fail(`Failed to revoke TrustGrant: ${outcome.left.message}`));
        return 1;
      }

      const revoked = outcome.right;
      if (json) {
        stdout(JSON.stringify({ id, revoked }, null, 2));
      } else if (revoked) {
        stdout(success(`Revoked TrustGrant ${id}.`));
      } else {
        stderr(fail(`TrustGrant "${id}" was not found or is already revoked.`));
        return 1;
      }
      return 0;
    }

    case "suggest": {
      const tracePaths: string[] = [];
      const dirPaths: string[] = [];
      let minCount = 2;
      let limit = 10;
      let scopeRaw: string | undefined;
      let workspaceRaw: string | undefined;
      let json = false;

      for (let i = 0; i < subArgs.length; i++) {
        const token = subArgs[i]!;
        if (token === "--json") json = true;
        else if (token === "--trace" && subArgs[i + 1] !== undefined) tracePaths.push(subArgs[++i]!);
        else if (token.startsWith("--trace=")) tracePaths.push(token.slice("--trace=".length));
        else if (token === "--dir" && subArgs[i + 1] !== undefined) dirPaths.push(subArgs[++i]!);
        else if (token.startsWith("--dir=")) dirPaths.push(token.slice("--dir=".length));
        else if (token === "--min-count" && subArgs[i + 1] !== undefined) {
          const n = Number(subArgs[++i]);
          if (!Number.isInteger(n) || n < 1) {
            stderr(fail("--min-count must be a positive integer."));
            return 2;
          }
          minCount = n;
        } else if (token.startsWith("--min-count=")) {
          const n = Number(token.slice("--min-count=".length));
          if (!Number.isInteger(n) || n < 1) {
            stderr(fail("--min-count must be a positive integer."));
            return 2;
          }
          minCount = n;
        } else if (token === "--limit" && subArgs[i + 1] !== undefined) {
          const n = Number(subArgs[++i]);
          if (!Number.isInteger(n) || n < 1) {
            stderr(fail("--limit must be a positive integer."));
            return 2;
          }
          limit = n;
        } else if (token.startsWith("--limit=")) {
          const n = Number(token.slice("--limit=".length));
          if (!Number.isInteger(n) || n < 1) {
            stderr(fail("--limit must be a positive integer."));
            return 2;
          }
          limit = n;
        } else if (token === "--scope" && subArgs[i + 1] !== undefined) scopeRaw = subArgs[++i];
        else if (token.startsWith("--scope=")) scopeRaw = token.slice("--scope=".length);
        else if (token === "--workspace" && subArgs[i + 1] !== undefined) workspaceRaw = subArgs[++i];
        else if (token.startsWith("--workspace=")) workspaceRaw = token.slice("--workspace=".length);
        else if (token.startsWith("-")) {
          stderr(fail(`Unknown option: "${token}".`));
          return 2;
        }
      }

      if (scopeRaw !== undefined && !VALID_SCOPES.has(scopeRaw)) {
        stderr(fail(`Invalid --scope "${scopeRaw}". Valid scopes: session, bot, workspace, global.`));
        return 2;
      }

      const suggestions = mineTrustSuggestions({
        tracePaths,
        dirPaths,
        minCount,
        limit,
        scope: (scopeRaw as TrustScope | undefined) ?? "workspace",
        workspaceRoot: workspaceRaw ? resolve(workspaceRaw) : process.cwd(),
      });

      if (json) {
        stdout(JSON.stringify({ suggestions, count: suggestions.length }, null, 2));
      } else if (suggestions.length === 0) {
        stdout(muted("No safe recurring tool calls found to suggest."));
      } else {
        stdout(section(`Suggested TrustGrants (${suggestions.length})`));
        for (const s of suggestions) {
          stdout(`  ${s.command}`);
          stdout(muted(`    ${s.rationale}`));
        }
      }
      return 0;
    }

    case "workspace": {
      const action = subArgs[0];
      const wsArgs = subArgs.slice(1);
      if (!action || action === "--help" || action === "-h" || action === "help") {
        stdout(section("rax trust workspace"));
        stdout("  rax trust workspace list [--json] [--include-expired] [--include-revoked]");
        stdout("  rax trust workspace add [path] [--reason <text>] [--json]");
        stdout("  rax trust workspace revoke <path|id> [--reason <text>] [--json]");
        return 0;
      }

      if (action === "list") {
        let storeFlag: string | undefined;
        let includeExpired = false;
        let includeRevoked = false;
        let json = false;

        for (let i = 0; i < wsArgs.length; i++) {
          const token = wsArgs[i]!;
          if (token === "--json") json = true;
          else if (token === "--include-expired") includeExpired = true;
          else if (token === "--include-revoked") includeRevoked = true;
          else if (token === "--store" && wsArgs[i + 1] !== undefined) storeFlag = wsArgs[++i];
          else if (token.startsWith("--store=")) storeFlag = token.slice("--store=".length);
          else if (token.startsWith("-")) {
            stderr(fail(`Unknown option: "${token}".`));
            return 2;
          }
        }

        if (!local && storeFlag === undefined) {
          const payload: Record<string, unknown> = {
            target: WORKSPACE_TRUST_TARGET,
            ...(includeExpired ? { includeExpired: true } : {}),
            ...(includeRevoked ? { includeRevoked: true } : {}),
          };
          const code = await tryCortexOp("trust.list", payload, args, io);
          if (code !== undefined) return code;
        }

        const storePath = resolveTrustStorePath(storeFlag, env, homeDir);
        const store = await Effect.runPromise(createFileBackedTrustGrantStore(storePath));
        const grants = await Effect.runPromise(
          listTrustedWorkspaces(store, { includeExpired, includeRevoked }),
        );

        if (json) {
          stdout(JSON.stringify({ workspaces: grants, count: grants.length }, null, 2));
        } else if (grants.length === 0) {
          stdout(muted("No trusted workspaces found."));
        } else {
          stdout(section(`Trusted Workspaces (${grants.length})`));
          for (const g of grants) {
            const label = g.scope === "session" ? "session-only" : "persistent";
            stdout(`  ${g.id}  [${label}]  ${g.workspaceRoot ?? "(unknown)"}`);
          }
        }
        return 0;
      }

      if (action === "add") {
        let targetPath: string | undefined;
        let reason: string | undefined;
        let storeFlag: string | undefined;
        let json = false;

        for (let i = 0; i < wsArgs.length; i++) {
          const token = wsArgs[i]!;
          if (token === "--json") json = true;
          else if (token === "--reason" && wsArgs[i + 1] !== undefined) reason = wsArgs[++i];
          else if (token.startsWith("--reason=")) reason = token.slice("--reason=".length);
          else if (token === "--store" && wsArgs[i + 1] !== undefined) storeFlag = wsArgs[++i];
          else if (token.startsWith("--store=")) storeFlag = token.slice("--store=".length);
          else if (token.startsWith("-")) {
            stderr(fail(`Unknown option: "${token}".`));
            return 2;
          } else if (targetPath === undefined) {
            targetPath = token;
          } else {
            stderr(fail(`Unexpected positional argument: "${token}".`));
            return 2;
          }
        }

        const resolvedPath = resolve(targetPath ?? process.cwd());
        const canonicalPath = canonicalizeWorkspaceRoot(resolvedPath);
        if (canonicalPath.length === 0) {
          stderr(fail(`Invalid workspace path: "${resolvedPath}".`));
          return 2;
        }

        if (isHomeDirectoryPath(canonicalPath, homeDir)) {
          // Home-folder safety guard: never persist $HOME forever.
          if (json) {
            stdout(
              JSON.stringify(
                {
                  workspaceRoot: canonicalPath,
                  isHomeDirectory: true,
                  persistence: "session-only",
                  persisted: false,
                  notice: HOME_FOLDER_TRUST_NOTICE,
                },
                null,
                2,
              ),
            );
          } else {
            stderr(fail(HOME_FOLDER_TRUST_NOTICE));
            stdout(muted("Home directory trust is session-only and will not be saved permanently."));
          }
          return 0;
        }

        if (!local && storeFlag === undefined) {
          const payload: Record<string, unknown> = {
            scope: "workspace",
            scopeOwnerId: WORKSPACE_TRUST_OWNER,
            workspaceRoot: canonicalPath,
            target: WORKSPACE_TRUST_TARGET,
            reason: reason ?? "Trusted workspace",
          };
          const code = await tryCortexOp("trust.grant", payload, args, io);
          if (code !== undefined) return code;
        }

        const storePath = resolveTrustStorePath(storeFlag, env, homeDir);
        const store = await Effect.runPromise(createFileBackedTrustGrantStore(storePath));
        const outcome = await Effect.runPromise(
          Effect.either(
            grantWorkspaceTrust(store, canonicalPath, {
              homeDir,
              ...(reason !== undefined ? { reason } : {}),
            }),
          ),
        );

        if (outcome._tag === "Left") {
          stderr(fail(`Failed to trust workspace: ${outcome.left.message}`));
          return 2;
        }

        const { grant, status } = outcome.right;
        if (json) {
          stdout(JSON.stringify({ grant, status, persisted: true }, null, 2));
        } else {
          stdout(success(`Trusted workspace ${status.canonicalPath}`));
          stdout(kv("Grant ID", grant.id));
          stdout(kv("Persistence", status.persistence));
        }
        return 0;
      }

      if (action === "revoke") {
        let pathOrId: string | undefined;
        let reason: string | undefined;
        let storeFlag: string | undefined;
        let json = false;

        for (let i = 0; i < wsArgs.length; i++) {
          const token = wsArgs[i]!;
          if (token === "--json") json = true;
          else if (token === "--reason" && wsArgs[i + 1] !== undefined) reason = wsArgs[++i];
          else if (token.startsWith("--reason=")) reason = token.slice("--reason=".length);
          else if (token === "--store" && wsArgs[i + 1] !== undefined) storeFlag = wsArgs[++i];
          else if (token.startsWith("--store=")) storeFlag = token.slice("--store=".length);
          else if (token.startsWith("-")) {
            stderr(fail(`Unknown option: "${token}".`));
            return 2;
          } else if (pathOrId === undefined) {
            pathOrId = token;
          } else {
            stderr(fail(`Unexpected positional argument: "${token}".`));
            return 2;
          }
        }

        if (!pathOrId) {
          stderr(fail("Missing required <path|id> argument. Usage: rax trust workspace revoke <path|id>"));
          return 2;
        }

        const storePath = resolveTrustStorePath(storeFlag, env, homeDir);
        const store = await Effect.runPromise(createFileBackedTrustGrantStore(storePath));
        const outcome = await Effect.runPromise(
          Effect.either(revokeWorkspaceTrust(store, pathOrId, { reason })),
        );
        if (outcome._tag === "Left") {
          stderr(fail(`Failed to revoke workspace trust: ${outcome.left.message}`));
          return 1;
        }

        const { revoked, revokedIds } = outcome.right;
        if (json) {
          stdout(JSON.stringify({ target: pathOrId, revoked, revokedIds }, null, 2));
        } else if (revoked) {
          stdout(success(`Revoked workspace trust for ${pathOrId} (${revokedIds.length} grant(s)).`));
        } else {
          stderr(fail(`No active workspace trust found for "${pathOrId}".`));
          return 1;
        }
        return 0;
      }

      stderr(fail(`Unknown workspace action: "${action}". Expected list, add, or revoke.`));
      return 2;
    }

    default:
      stderr(
        fail(
          `Unknown trust subcommand: "${subcommand}". Expected list, add, revoke, suggest, or workspace.`,
        ),
      );
      stderr(muted("Run `rax trust --help` for usage."));
      return 1;
  }
}
