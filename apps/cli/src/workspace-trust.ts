/**
 * One-time workspace trust gate for `rax` CLI (Item 355).
 *
 * Built directly on `@reactive-agents/core`'s `checkWorkspaceTrust` and
 * `grantWorkspaceTrust` (`TrustGrantStore` with canonical `workspaceRoot`).
 *
 * Home-folder safety guard: when the resolved workspace is `$HOME`, trust is
 * strictly session-only in memory and is NEVER persisted to disk.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import {
  HOME_FOLDER_TRUST_NOTICE,
  checkWorkspaceTrust,
  grantWorkspaceTrust,
  type TrustGrantStoreService,
  type WorkspaceTrustStatus,
} from "@reactive-agents/core";
import { terminalPrompt, type McpConfigEntry, type TrustPrompt } from "./agent-file.js";
import {
  createFileBackedTrustGrantStore,
  resolveTrustStorePath,
} from "./commands/trust-store-local.js";

/** Options for {@link checkOrPromptWorkspaceTrust}. */
export interface WorkspaceTrustGateOptions {
  /** Pre-constructed store (defaults to local JSON store via `resolveTrustStorePath`). */
  readonly store?: TrustGrantStoreService;
  /** Override local trust store path when `store` is omitted. */
  readonly storePath?: string;
  /** Accept the workspace trust prompt non-interactively (`--yes` / `-y`). */
  readonly yes?: boolean;
  /** True when the run is read-only and has no project-local MCP servers to gate. */
  readonly readOnly?: boolean;
  /** Project-local `.rax/mcp.json` server entries, if any. */
  readonly mcpServers?: readonly McpConfigEntry[];
  /** Ephemeral session ID for this CLI invocation. */
  readonly sessionId?: string;
  /** Override for `os.homedir()` (deterministic testing). */
  readonly homeDir?: string;
  /** Environment variables (for `RAX_TRUST_FILE` / `CI` detection). */
  readonly env?: NodeJS.ProcessEnv;
  /** Interactive prompt adapter (defaults to `terminalPrompt()`). */
  readonly prompt?: TrustPrompt;
}

/** Outcome of {@link checkOrPromptWorkspaceTrust}. */
export type WorkspaceTrustDecision =
  | {
      readonly outcome: "trusted";
      readonly status: WorkspaceTrustStatus;
      readonly persisted: boolean;
    }
  | {
      readonly outcome: "read-only";
      readonly status: WorkspaceTrustStatus;
      readonly persisted: false;
    }
  | {
      readonly outcome: "declined";
      readonly status: WorkspaceTrustStatus;
      readonly message: string;
      readonly detail?: string;
    }
  | {
      readonly outcome: "untrusted-non-interactive";
      readonly status: WorkspaceTrustStatus;
      readonly message: string;
      readonly detail: string;
    };

/** Format the calm one-time `"Trust this workspace?"` terminal prompt text. */
export function formatWorkspaceTrustPrompt(
  status: WorkspaceTrustStatus,
  mcpServers: readonly McpConfigEntry[] = [],
): string {
  const lines: string[] = [
    "",
    "Trust this workspace?",
    `  ${status.canonicalPath}`,
  ];
  const localServers = mcpServers.filter((s) => s.command !== undefined);
  if (localServers.length > 0) {
    lines.push("  Project-local .rax/mcp.json servers that will be enabled:");
    for (const srv of localServers) {
      lines.push(`    - ${srv.name}: ${[srv.command, ...(srv.args ?? [])].join(" ")}`);
    }
  }
  if (status.isHomeDirectory) {
    lines.push(`  Note: ${HOME_FOLDER_TRUST_NOTICE}`);
  }
  lines.push("Yes, trust this workspace? [y/N] (No keeps read-only / cancels): ");
  return lines.join("\n");
}

/** True when a workspace contains a project-local `.rax/mcp.json` file. */
export function hasWorkspaceMcpConfig(workspacePath: string): boolean {
  return existsSync(join(resolve(workspacePath), ".rax", "mcp.json"));
}

/**
 * Evaluate and (when interactive) prompt for one-time workspace trust.
 *
 * - Already trusted workspaces pass immediately without prompting.
 * - Read-only runs without project-local MCP servers return `"read-only"` without hanging.
 * - `$HOME` is NEVER persisted to disk even when accepted interactively or via `--yes`;
 *   it returns `persisted: false` and `status.persistence === "session-only"`.
 * - Non-interactive environments (CI / piped stdin) without `--yes` never hang.
 */
export async function checkOrPromptWorkspaceTrust(
  workspacePath: string,
  opts: WorkspaceTrustGateOptions = {},
): Promise<WorkspaceTrustDecision> {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? homedir();
  const sessionId = opts.sessionId ?? `cli-${process.pid}`;
  const mcpServers = opts.mcpServers ?? [];
  const hasLocalMcp = mcpServers.some((s) => s.command !== undefined);

  const store =
    opts.store ??
    (await Effect.runPromise(
      createFileBackedTrustGrantStore(
        resolveTrustStorePath(opts.storePath, env, homeDir),
      ),
    ));

  const status = await Effect.runPromise(
    checkWorkspaceTrust(store, workspacePath, { sessionId, homeDir }),
  );

  if (status.trusted) {
    return {
      outcome: "trusted",
      status,
      persisted: status.persistence === "persistent",
    };
  }

  if (opts.readOnly && !hasLocalMcp) {
    return {
      outcome: "read-only",
      status,
      persisted: false,
    };
  }

  const acceptWorkspace = async (reason: string): Promise<WorkspaceTrustDecision> => {
    if (status.isHomeDirectory) {
      // Home-folder safety guard: NEVER persist $HOME to the local trust store.
      return {
        outcome: "trusted",
        status: {
          ...status,
          trusted: true,
          persistence: "session-only",
          notice: HOME_FOLDER_TRUST_NOTICE,
        },
        persisted: false,
      };
    }

    const granted = await Effect.runPromise(
      grantWorkspaceTrust(store, workspacePath, {
        sessionId,
        homeDir,
        reason,
      }),
    );
    return {
      outcome: "trusted",
      status: granted.status,
      persisted: granted.status.persistence === "persistent",
    };
  };

  if (opts.yes) {
    return acceptWorkspace("Trusted via --yes");
  }

  const prompt = opts.prompt ?? terminalPrompt();
  const isCi = env.CI === "true" || env.CI === "1";

  if (prompt.interactive && !isCi) {
    const answer = await prompt.ask(formatWorkspaceTrustPrompt(status, mcpServers));
    if (/^y(es)?$/i.test(answer.trim())) {
      return acceptWorkspace("Trusted interactively via rax CLI");
    }
    return {
      outcome: "declined",
      status,
      message: `Workspace "${status.canonicalPath}" was not trusted; keeping read-only / cancelled.`,
    };
  }

  return {
    outcome: "untrusted-non-interactive",
    status,
    message: `Workspace "${status.canonicalPath}" is not trusted.`,
    detail:
      "Run `rax trust workspace add` for this folder, or pass `--yes` to trust non-interactively.",
  };
}
