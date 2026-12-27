/**
 * `rax policy check <tool> [--args <json>] [--posture <posture>] [--workspace <path>] [--json]`
 *
 * Codex-style dry-run policy evaluator backed by `@reactive-agents/tools`'s
 * real 7-step `ToolPolicyGate` precedence lattice and `@reactive-agents/core`'s
 * `TrustGrantStore` (zero parallel policy logic).
 */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Effect } from "effect";
import {
  canonicalizeWorkspaceRoot,
  type MCPToolAnnotationsLike,
  type MCPTrustMode,
  type PauseReasonKind,
  type TrustGrant,
  type TrustGrantId,
  type TrustGrantStoreService,
  type TrustScope,
} from "@reactive-agents/core";
import {
  APPROVAL_POSTURES,
  builtinTools,
  checkSafeFloor,
  classifyMCPToolMutation,
  classifyShellCommand,
  makeToolPolicyGate,
  matchToolPolicyPattern,
  mcpToolAnnotationsHash,
  resolveToolEffect,
  shellExecuteTool,
  type ApprovalPosture,
  type ToolEffect,
  type ToolPolicyAction,
  type ToolPolicyRule,
} from "@reactive-agents/tools";
import { box, fail, kv, muted, section, warn } from "../ui.js";
import type { CortexOpsIo } from "./cortex-ops.js";
import {
  createFileBackedTrustGrantStore,
  resolveTrustStorePath,
} from "./trust-store-local.js";

/** Help text for `rax policy` and `rax policy check`. */
export const HELP_POLICY = `
  Usage: rax policy check <tool> [options]

  Dry-run a tool call through the 7-step ToolPolicyGate precedence lattice:
    1. Safe Floor (non-overridable)
    2. Explicit Deny
    3. Explicit Ask
    4. Active Allow (TrustGrant)
    5. Posture Default
    6. answer-for-me Judge
    7. Human DecisionGate

  Options:
    --args <json>           JSON object of tool arguments (default: {})
    --posture <posture>     Approval posture: ${APPROVAL_POSTURES.join(" | ")} (default: auto)
    --workspace <path>      Workspace root for path confinement & workspace grants (default: cwd)
    --mcp-server <name>     MCP server name (auto-detected from <server>/<tool>)
    --trust-mode <mode>     MCP trustMode: ask | trust-hints | read-only-server | trust-all (default: ask)
    --annotations <json>    JSON object of MCP ToolAnnotations (readOnlyHint, destructiveHint, openWorldHint)
    --allow <csv>           Comma-separated explicit allow rules (exact or glob)
    --deny <csv>            Comma-separated explicit deny rules (exact or glob)
    --ask <csv>             Comma-separated explicit require-approval rules (exact or glob)
    --session <id>          Session id for session-scoped grants (default: cli)
    --agent <id>            Agent/bot id for bot-scoped grants (default: cli)
    --store <path>          Path to local trust grants JSON file
    --json                  Output machine-readable JSON
    --help, -h              Show this help

  Example:
    rax policy check shell-execute --args '{"command":"bun test"}' --posture auto
    rax policy check shell-execute --args '{"command":"bun test && rm -rf /"}' --posture auto
    rax policy check docs/search --annotations '{"readOnlyHint":true}' --trust-mode ask
`.trimEnd();

/** The 7 named precedence layers in the ToolPolicyGate lattice. */
export type PolicyLatticeLayer =
  | "Safe Floor"
  | "Explicit Deny"
  | "Explicit Ask"
  | "Active Allow (TrustGrant)"
  | "Posture Default"
  | "answer-for-me Judge"
  | "Human DecisionGate";

/** Dry-run outcome for a single tool call. */
export type PolicyCheckOutcome = "execute" | "pause" | "deny";

/** Input options for {@link evaluatePolicyCheck}. */
export interface PolicyCheckOptions {
  readonly toolName: string;
  readonly args?: Record<string, unknown>;
  readonly posture?: ApprovalPosture;
  readonly workspaceRoot?: string;
  readonly mcpServer?: string;
  readonly mcpTrustMode?: MCPTrustMode;
  readonly annotations?: MCPToolAnnotationsLike;
  readonly allowRules?: readonly string[];
  readonly denyRules?: readonly string[];
  readonly askRules?: readonly string[];
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly storePath?: string;
  readonly trustGrantStore?: TrustGrantStoreService;
  readonly now?: number;
}

/** Structured result returned by {@link evaluatePolicyCheck}. */
export interface PolicyCheckResult {
  readonly toolName: string;
  readonly outcome: PolicyCheckOutcome;
  readonly decision: ToolPolicyAction;
  readonly decidingLayer: PolicyLatticeLayer;
  readonly escalatesTo?: PolicyLatticeLayer;
  readonly effect: ToolEffect;
  readonly category: "read" | "write" | "destructive" | "mcp" | "shell" | "unknown";
  readonly posture: ApprovalPosture;
  readonly workspaceRoot: string;
  readonly safeFloor: boolean;
  readonly safeFloorRule?: string;
  readonly pauseReasonKind?: PauseReasonKind;
  readonly reason: string;
  readonly matchedRule?: string;
  readonly matchedGrant?: {
    readonly id: TrustGrantId;
    readonly scope: TrustScope;
    readonly target: string;
  };
  readonly expiredGrant?: TrustGrant;
  readonly shell?: {
    readonly command: string;
    readonly argvPrefix?: string;
    readonly matchedRule?: string;
    readonly matchedSegment?: string;
  };
  readonly mcp?: {
    readonly server: string;
    readonly trustMode: MCPTrustMode;
    readonly annotationsHash?: string;
  };
}

const VALID_MCP_TRUST_MODES: ReadonlySet<string> = new Set([
  "ask",
  "trust-hints",
  "read-only-server",
  "trust-all",
]);

const BUILTIN_DEF_MAP = new Map([
  ...builtinTools.map((t) => [t.definition.name, t.definition] as const),
  [shellExecuteTool.name, shellExecuteTool] as const,
]);

function extractShellArgvPrefix(command: string): string | undefined {
  const trimmed = command.trim();
  if (trimmed.length === 0) return undefined;
  const firstSegment = trimmed.split(/\s*(?:&&|\|\||;|\||\n)\s*/)[0]?.trim() ?? "";
  const tokens = firstSegment.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) return undefined;
  return tokens.length >= 2 ? `${tokens[0]} ${tokens[1]}` : tokens[0];
}

function findMatchedExplicitRule(
  toolName: string,
  rules: Readonly<Record<string, ToolPolicyRule>> | undefined,
): { readonly pattern: string; readonly action: ToolPolicyAction } | undefined {
  if (!rules) return undefined;
  if (rules[toolName] !== undefined) {
    return { pattern: toolName, action: rules[toolName]!.action ?? "allow" };
  }
  let best: { pattern: string; action: ToolPolicyAction; literalLen: number } | undefined;
  for (const [pattern, rule] of Object.entries(rules)) {
    if (!pattern.includes("*")) continue;
    if (!matchToolPolicyPattern(pattern, toolName)) continue;
    const literalLen = pattern.replace(/\*/g, "").length;
    if (
      best === undefined ||
      literalLen > best.literalLen ||
      (literalLen === best.literalLen && pattern.length > best.pattern.length)
    ) {
      best = { pattern, action: rule.action ?? "allow", literalLen };
    }
  }
  return best ? { pattern: best.pattern, action: best.action } : undefined;
}

/**
 * Evaluate a tool call dry-run through the real `@reactive-agents/tools`
 * `ToolPolicyGate` 7-step precedence lattice without mutating grant counters.
 */
export async function evaluatePolicyCheck(
  opts: PolicyCheckOptions,
  io: CortexOpsIo = {},
): Promise<PolicyCheckResult> {
  const posture: ApprovalPosture = opts.posture ?? "auto";
  const args = opts.args ?? {};
  const rawWorkspace = opts.workspaceRoot ?? process.cwd();
  const workspaceRoot = canonicalizeWorkspaceRoot(resolve(rawWorkspace));
  const sessionId = opts.sessionId ?? "cli";
  const agentId = opts.agentId ?? "cli";

  const isShell = opts.toolName === "shell-execute" || opts.toolName === "shell";
  const slashIdx = opts.toolName.indexOf("/");
  const mcpServer =
    opts.mcpServer ?? (slashIdx > 0 ? opts.toolName.slice(0, slashIdx) : undefined);
  const mcpTrustMode: MCPTrustMode = opts.mcpTrustMode ?? "ask";

  let effect: ToolEffect = "unknown";
  let shellInfo: PolicyCheckResult["shell"];
  let mcpInfo: PolicyCheckResult["mcp"];
  let annotationsHash: string | undefined;

  if (isShell) {
    const command = typeof args.command === "string" ? args.command : "";
    const classified = classifyShellCommand(command, {
      workspaceRoots: [workspaceRoot],
    });
    effect = classified.effect;
    shellInfo = {
      command,
      argvPrefix: extractShellArgvPrefix(command),
      ...(classified.matchedRule !== undefined ? { matchedRule: classified.matchedRule } : {}),
      ...(classified.matchedSegment !== undefined ? { matchedSegment: classified.matchedSegment } : {}),
    };
  } else if (mcpServer !== undefined) {
    const bareTool = slashIdx > 0 ? opts.toolName.slice(slashIdx + 1) : opts.toolName;
    const mutates = classifyMCPToolMutation(
      { trustMode: mcpTrustMode },
      bareTool,
      opts.annotations,
    );
    if (mutates === false) {
      effect = "read";
    } else if (mutates === true) {
      effect = opts.annotations?.destructiveHint === true ? "destructive" : "write";
    } else {
      effect = "unknown";
    }
    annotationsHash = mcpToolAnnotationsHash(opts.annotations, effect);
    mcpInfo = {
      server: mcpServer,
      trustMode: mcpTrustMode,
      annotationsHash,
    };
  } else {
    const builtinDef = BUILTIN_DEF_MAP.get(opts.toolName);
    if (builtinDef !== undefined) {
      effect = resolveToolEffect(builtinDef, args);
    }
  }

  // Build explicit user rules (Deny > Ask > Allow on duplicate entries).
  const explicitRules: Record<string, ToolPolicyRule> = {};
  for (const p of opts.allowRules ?? []) {
    if (p.trim()) explicitRules[p.trim()] = { action: "allow" };
  }
  for (const p of opts.askRules ?? []) {
    if (p.trim()) explicitRules[p.trim()] = { action: "require-approval" };
  }
  for (const p of opts.denyRules ?? []) {
    if (p.trim()) explicitRules[p.trim()] = { action: "deny" };
  }
  const hasExplicitRules = Object.keys(explicitRules).length > 0;

  const store =
    opts.trustGrantStore ??
    (await Effect.runPromise(
      createFileBackedTrustGrantStore(
        resolveTrustStorePath(opts.storePath, io.env ?? process.env, io.homeDir ?? homedir()),
      ),
    ));

  const gate = await Effect.runPromise(
    makeToolPolicyGate({
      posture,
      ...(hasExplicitRules ? { rules: explicitRules } : {}),
      trustGrantStore: store,
    }),
  );

  const req = {
    toolName: opts.toolName,
    riskLevel: undefined,
    requiresApproval: false,
    arguments: args,
    agentId,
    sessionId,
    effect,
    workspaceRoot,
    botId: agentId,
    ...(mcpServer !== undefined ? { mcpServer } : {}),
    ...(opts.annotations !== undefined ? { annotations: opts.annotations } : {}),
    ...(annotationsHash !== undefined ? { annotationsHash } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  };

  const safeFloorCheck = checkSafeFloor(req);
  const decision = await Effect.runPromise(
    gate.inspect ? gate.inspect(req) : gate.evaluate(req),
  );
  const matchedExplicit = findMatchedExplicitRule(opts.toolName, explicitRules);

  let decidingLayer: PolicyLatticeLayer;
  let escalatesTo: PolicyLatticeLayer | undefined;
  let matchedRule: string | undefined;

  if (decision.safeFloor === true || safeFloorCheck.hit) {
    decidingLayer = "Safe Floor";
    matchedRule = safeFloorCheck.hit ? safeFloorCheck.rule : "safe-floor";
  } else if (matchedExplicit !== undefined && matchedExplicit.action === "deny") {
    decidingLayer = "Explicit Deny";
    matchedRule = matchedExplicit.pattern;
  } else if (matchedExplicit !== undefined && matchedExplicit.action === "require-approval") {
    decidingLayer = "Explicit Ask";
    matchedRule = matchedExplicit.pattern;
    escalatesTo = "Human DecisionGate";
  } else if (decision.matchedGrantId !== undefined) {
    decidingLayer = "Active Allow (TrustGrant)";
    matchedRule = decision.matchedGrantTarget;
  } else if (
    decision.pauseReasonKind === "mcp-annotations-changed" ||
    decision.pauseReasonKind === "grant-expired"
  ) {
    decidingLayer = "Active Allow (TrustGrant)";
    escalatesTo = decision.decision === "require-approval" ? "Human DecisionGate" : undefined;
  } else if (decision.decision === "require-approval") {
    if (posture === "answer-for-me") {
      decidingLayer = "answer-for-me Judge";
      escalatesTo = "Human DecisionGate";
    } else {
      decidingLayer = "Posture Default";
      escalatesTo = "Human DecisionGate";
    }
    matchedRule = `posture:${posture}:effect:${effect}`;
  } else {
    decidingLayer = "Posture Default";
    matchedRule = matchedExplicit?.pattern ?? `posture:${posture}:effect:${effect}`;
  }

  const outcome: PolicyCheckOutcome =
    decision.decision === "allow"
      ? "execute"
      : decision.decision === "deny"
        ? "deny"
        : "pause";

  const category: PolicyCheckResult["category"] = isShell
    ? "shell"
    : mcpServer !== undefined
      ? "mcp"
      : effect;

  const reason =
    decision.reason ??
    (decision.matchedGrantTarget !== undefined
      ? `Authorized by active ${decision.matchedGrantScope ?? "scoped"} TrustGrant "${decision.matchedGrantTarget}".`
      : outcome === "execute"
        ? `Allowed by ${decidingLayer} (${posture} posture, effect=${effect}).`
        : outcome === "deny"
          ? `Denied by ${decidingLayer} (${posture} posture, effect=${effect}).`
          : `Paused for approval by ${decidingLayer} (${posture} posture, effect=${effect}).`);

  return {
    toolName: opts.toolName,
    outcome,
    decision: decision.decision,
    decidingLayer,
    ...(escalatesTo !== undefined ? { escalatesTo } : {}),
    effect,
    category,
    posture,
    workspaceRoot,
    safeFloor: decision.safeFloor === true,
    ...(safeFloorCheck.hit ? { safeFloorRule: safeFloorCheck.rule } : {}),
    ...(decision.pauseReasonKind !== undefined ? { pauseReasonKind: decision.pauseReasonKind } : {}),
    reason,
    ...(matchedRule !== undefined ? { matchedRule } : {}),
    ...(decision.matchedGrantId !== undefined &&
    decision.matchedGrantScope !== undefined &&
    decision.matchedGrantTarget !== undefined
      ? {
          matchedGrant: {
            id: decision.matchedGrantId,
            scope: decision.matchedGrantScope,
            target: decision.matchedGrantTarget,
          },
        }
      : {}),
    ...(decision.expiredGrant !== undefined ? { expiredGrant: decision.expiredGrant } : {}),
    ...(shellInfo !== undefined ? { shell: shellInfo } : {}),
    ...(mcpInfo !== undefined ? { mcp: mcpInfo } : {}),
  };
}

function parseCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function formatPolicyCheckHuman(res: PolicyCheckResult): string {
  const lines: string[] = [];
  const outcomeLabel =
    res.outcome === "execute"
      ? "EXECUTE (allow)"
      : res.outcome === "deny"
        ? "DENY (blocked)"
        : "PAUSE (require-approval)";

  lines.push(section(`Policy Check: ${res.toolName}`));
  lines.push(kv("Outcome", outcomeLabel));
  lines.push(
    kv(
      "Layer",
      res.escalatesTo ? `${res.decidingLayer} -> ${res.escalatesTo}` : res.decidingLayer,
    ),
  );
  lines.push(kv("Effect", `${res.effect} (category: ${res.category})`));
  lines.push(kv("Posture", res.posture));
  if (res.matchedRule) {
    lines.push(kv("Matched Rule", res.matchedRule));
  }
  if (res.matchedGrant) {
    lines.push(
      kv(
        "TrustGrant",
        `${res.matchedGrant.id} [${res.matchedGrant.scope}] ${res.matchedGrant.target}`,
      ),
    );
  }
  if (res.pauseReasonKind) {
    lines.push(kv("Pause Reason", res.pauseReasonKind));
  }
  if (res.shell) {
    lines.push(kv("Shell Command", res.shell.command));
    if (res.shell.argvPrefix) {
      lines.push(kv("Argv Prefix", res.shell.argvPrefix));
    }
    if (res.shell.matchedRule) {
      lines.push(kv("Shell Classifier", res.shell.matchedRule));
    }
  }
  if (res.mcp) {
    lines.push(kv("MCP Server", `${res.mcp.server} (trustMode: ${res.mcp.trustMode})`));
  }
  lines.push(kv("Reason", res.reason));
  if (res.safeFloor) {
    lines.push(warn("Safe Floor triggered: non-overridable by any TrustGrant or posture."));
  }
  if (res.outcome === "pause" && res.pauseReasonKind !== "destructive" && !res.safeFloor) {
    lines.push(muted("Tip: use `rax trust add <target> --scope workspace` to grant recurring safe calls."));
  }
  return lines.join("\n");
}

/** CLI entry point for `rax policy <subcommand> [options]`. */
export async function runPolicy(
  args: string[],
  io: CortexOpsIo = {},
): Promise<number> {
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));

  if (
    args.length === 0 ||
    args[0] === "--help" ||
    args[0] === "-h" ||
    args[0] === "help"
  ) {
    box(HELP_POLICY, { title: " rax policy " });
    return 0;
  }

  const subcommand = args[0];
  if (subcommand !== "check") {
    stderr(fail(`Unknown policy subcommand: "${subcommand}". Expected "check".`));
    stderr(muted("Run `rax policy --help` for usage."));
    return 1;
  }

  const rest = args.slice(1);
  if (rest.length === 0 || rest.includes("--help") || rest.includes("-h")) {
    box(HELP_POLICY, { title: " rax policy check " });
    return 0;
  }

  let toolName: string | undefined;
  let argsJson: string | undefined;
  let postureRaw: string | undefined;
  let workspaceRoot: string | undefined;
  let mcpServer: string | undefined;
  let trustModeRaw: string | undefined;
  let annotationsJson: string | undefined;
  let sessionId: string | undefined;
  let agentId: string | undefined;
  let storePath: string | undefined;
  let json = false;
  const allowRules: string[] = [];
  const denyRules: string[] = [];
  const askRules: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === "--json") {
      json = true;
    } else if (token === "--args" && rest[i + 1] !== undefined) {
      argsJson = rest[++i];
    } else if (token.startsWith("--args=")) {
      argsJson = token.slice("--args=".length);
    } else if (token === "--posture" && rest[i + 1] !== undefined) {
      postureRaw = rest[++i];
    } else if (token.startsWith("--posture=")) {
      postureRaw = token.slice("--posture=".length);
    } else if (token === "--workspace" && rest[i + 1] !== undefined) {
      workspaceRoot = rest[++i];
    } else if (token.startsWith("--workspace=")) {
      workspaceRoot = token.slice("--workspace=".length);
    } else if (token === "--mcp-server" && rest[i + 1] !== undefined) {
      mcpServer = rest[++i];
    } else if (token.startsWith("--mcp-server=")) {
      mcpServer = token.slice("--mcp-server=".length);
    } else if (token === "--trust-mode" && rest[i + 1] !== undefined) {
      trustModeRaw = rest[++i];
    } else if (token.startsWith("--trust-mode=")) {
      trustModeRaw = token.slice("--trust-mode=".length);
    } else if (token === "--annotations" && rest[i + 1] !== undefined) {
      annotationsJson = rest[++i];
    } else if (token.startsWith("--annotations=")) {
      annotationsJson = token.slice("--annotations=".length);
    } else if (token === "--allow" && rest[i + 1] !== undefined) {
      allowRules.push(...parseCsv(rest[++i]!));
    } else if (token.startsWith("--allow=")) {
      allowRules.push(...parseCsv(token.slice("--allow=".length)));
    } else if (token === "--deny" && rest[i + 1] !== undefined) {
      denyRules.push(...parseCsv(rest[++i]!));
    } else if (token.startsWith("--deny=")) {
      denyRules.push(...parseCsv(token.slice("--deny=".length)));
    } else if (token === "--ask" && rest[i + 1] !== undefined) {
      askRules.push(...parseCsv(rest[++i]!));
    } else if (token.startsWith("--ask=")) {
      askRules.push(...parseCsv(token.slice("--ask=".length)));
    } else if (token === "--session" && rest[i + 1] !== undefined) {
      sessionId = rest[++i];
    } else if (token.startsWith("--session=")) {
      sessionId = token.slice("--session=".length);
    } else if (token === "--agent" && rest[i + 1] !== undefined) {
      agentId = rest[++i];
    } else if (token.startsWith("--agent=")) {
      agentId = token.slice("--agent=".length);
    } else if (token === "--store" && rest[i + 1] !== undefined) {
      storePath = rest[++i];
    } else if (token.startsWith("--store=")) {
      storePath = token.slice("--store=".length);
    } else if (token.startsWith("-")) {
      stderr(fail(`Unknown option: "${token}".`));
      return 2;
    } else if (toolName === undefined) {
      toolName = token;
    } else {
      stderr(fail(`Unexpected positional argument: "${token}".`));
      return 2;
    }
  }

  if (!toolName) {
    stderr(fail("Missing required <tool> argument. Usage: rax policy check <tool> [options]"));
    return 2;
  }

  let parsedArgs: Record<string, unknown> = {};
  if (argsJson !== undefined) {
    try {
      const val: unknown = JSON.parse(argsJson);
      if (val === null || typeof val !== "object" || Array.isArray(val)) {
        stderr(fail("--args must be a JSON object."));
        return 2;
      }
      parsedArgs = val as Record<string, unknown>;
    } catch (err) {
      stderr(fail(`Invalid --args JSON: ${err instanceof Error ? err.message : String(err)}`));
      return 2;
    }
  }

  let parsedAnnotations: MCPToolAnnotationsLike | undefined;
  if (annotationsJson !== undefined) {
    try {
      const val: unknown = JSON.parse(annotationsJson);
      if (val === null || typeof val !== "object" || Array.isArray(val)) {
        stderr(fail("--annotations must be a JSON object."));
        return 2;
      }
      parsedAnnotations = val as MCPToolAnnotationsLike;
    } catch (err) {
      stderr(
        fail(`Invalid --annotations JSON: ${err instanceof Error ? err.message : String(err)}`),
      );
      return 2;
    }
  }

  let posture: ApprovalPosture = "auto";
  if (postureRaw !== undefined) {
    if (!(APPROVAL_POSTURES as readonly string[]).includes(postureRaw)) {
      stderr(
        fail(
          `Invalid --posture "${postureRaw}". Valid postures: ${APPROVAL_POSTURES.join(", ")}.`,
        ),
      );
      return 2;
    }
    posture = postureRaw as ApprovalPosture;
  }

  let mcpTrustMode: MCPTrustMode = "ask";
  if (trustModeRaw !== undefined) {
    if (!VALID_MCP_TRUST_MODES.has(trustModeRaw)) {
      stderr(
        fail(
          `Invalid --trust-mode "${trustModeRaw}". Valid modes: ask, trust-hints, read-only-server, trust-all.`,
        ),
      );
      return 2;
    }
    mcpTrustMode = trustModeRaw as MCPTrustMode;
  }

  const result = await evaluatePolicyCheck(
    {
      toolName,
      args: parsedArgs,
      posture,
      workspaceRoot,
      mcpServer,
      mcpTrustMode,
      annotations: parsedAnnotations,
      allowRules,
      denyRules,
      askRules,
      sessionId,
      agentId,
      storePath,
    },
    io,
  );

  if (json) {
    stdout(JSON.stringify(result, null, 2));
  } else {
    stdout(formatPolicyCheckHuman(result));
  }
  return 0;
}
