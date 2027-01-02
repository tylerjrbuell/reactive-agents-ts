/**
 * The run token a shell holds while a run uses it.
 *
 * A run's shell calls the typed ops API (`/api/ops`) with `CORTEX_RUN_TOKEN` and `CORTEX_URL`
 * (`run-tokens.ts`). The token is minted when the run starts and revoked when it ends, whether it
 * ends by success, error or cancellation (the caller ends the lease in a `finally`).
 *
 * One lease serves one agent. The agent's shell reads `env` at every call (`ShellExecuteConfig.env`),
 * so a chat session, whose agent is cached across turns, mints a fresh token at each turn and the
 * previous turn's token is already revoked. A desk run or gateway run has one turn: one lease, one token.
 */
import { shellExecuteRequested } from "./cortex-to-agent-config.js";
import type { RunTokenService } from "./run-tokens.js";
import { runTokenEnv } from "./run-tokens.js";
import type { ToolPosture } from "./tool-posture.js";

/** What mints a lease: the token service and where the ops API listens (read at lease start, after the server is bound). */
export interface RunShellCredentials {
  readonly tokens: RunTokenService;
  readonly cortexUrl: () => string;
}

/** The token a shell holds while one run (or one chat turn) uses it. */
export interface ShellLease {
  /** The shell's environment. Handed to the build once; `begin` and `end` change its entries. */
  readonly env: Record<string, string>;
  /** Mint a token (scoped to the posture) and put it in {@link env}. Revokes any earlier token of this lease. */
  readonly begin: () => void;
  /** Revoke the token and remove it from {@link env}. Safe to call twice. */
  readonly end: () => void;
}

/**
 * A lease for a build whose shell is on, or `undefined` when there are no credentials to give
 * (the server has not attached them) or the build registers no shell (a tools-off chat, a
 * shell-less posture). Pass `lease.env` to the build as `terminalShellEnv`.
 */
export function shellLeaseForBuild(
  credentials: RunShellCredentials | undefined,
  params: Parameters<typeof shellExecuteRequested>[0],
  input: { readonly runKey: string; readonly posture: ToolPosture; readonly botId?: string | undefined },
): ShellLease | undefined {
  if (credentials === undefined || !shellExecuteRequested(params)) return undefined;
  return openShellLease(credentials, input);
}

/** Variable names {@link ShellLease.env} carries. */
const TOKEN_VAR = "CORTEX_RUN_TOKEN";

/**
 * A lease for one run key. `runKey` names the run in the token's grant (a run id, or for chat the
 * session's `chat:<id>`); `posture` decides the scopes (`scopesForPosture`: Read-only holds `read`,
 * the others `read` and `write`, never `destructive`). `botId` names the Bot whose run this is, from
 * server records, so `/api/ops` can hold the shell to that sender; leave it unset for non-Bot runs.
 */
export function openShellLease(
  credentials: RunShellCredentials,
  input: { readonly runKey: string; readonly posture: ToolPosture; readonly botId?: string | undefined },
): ShellLease {
  const env: Record<string, string> = {};
  const end = (): void => {
    credentials.tokens.revokeRun(input.runKey);
    delete env[TOKEN_VAR];
  };
  return {
    env,
    begin: () => {
      end();
      const { token } = credentials.tokens.mint({
        runId: input.runKey,
        posture: input.posture,
        ...(input.botId !== undefined ? { botId: input.botId } : {}),
      });
      Object.assign(env, runTokenEnv(token, credentials.cortexUrl()));
    },
    end,
  };
}
