/**
 * What a desk run (Lab / `POST /api/runs`) needs for its host shell, the same as a chat turn and a
 * gateway fire get (`chat-session-service.ts`, `gateway-process-manager.ts`):
 *
 * - the Settings verify command, filled into `harness.verifyCommand` once when the run starts, so the
 *   build, the stored launch snapshot (Rerun) and a later continue (config hash) all see one value;
 * - a run token lease (`run-shell-lease.ts`): minted just before `agent.run`, revoked when the run
 *   settles or is ended.
 *
 * Both are optional: a bare test runner has neither the Settings database nor token credentials.
 */
import { getGatewayAgent } from "../db/queries.js";
import type { CortexDb } from "../db/toolset-queries.js";
import { shellExecuteRequested } from "./cortex-to-agent-config.js";
import type { LaunchParams } from "./runner-service.js";
import { shellLeaseForBuild, type RunShellCredentials, type ShellLease } from "./run-shell-lease.js";
import { withSettingsVerifyCommand } from "./verify-command.js";

/** What the desk runner is given to build a run's shell. */
export interface DeskShellOptions {
  /** Run-token source, read at each run start (the server attaches it after the ops API exists). */
  readonly credentials?: () => RunShellCredentials | undefined;
  /** Settings database, read for the verify command. */
  readonly db?: CortexDb;
}

/**
 * `params` with the Settings verify command in `harness` when the run's build registers the host
 * shell and its own harness sets none (a tools-off run gets none). Same object when nothing is added.
 */
export function withDeskVerifyCommand(options: DeskShellOptions, params: LaunchParams): LaunchParams {
  if (options.db === undefined || !shellExecuteRequested(params)) return params;
  const harness = withSettingsVerifyCommand(options.db, params.harness);
  return harness === params.harness ? params : { ...params, ...(harness ? { harness } : {}) };
}

/**
 * The run's token lease, not yet begun, or `undefined` without credentials or without a shell.
 * The token's scopes follow the run's `toolPosture`; a run that sets none holds the legacy
 * `explicit` scopes (`read`, `write`). `agentId` is the stored agent of a run being continued or
 * forked: when it is a Bot (a crashed gateway run), the token is bound to that Bot.
 */
export function deskShellLease(
  options: DeskShellOptions,
  params: LaunchParams,
  runId: string,
  agentId?: string,
): ShellLease | undefined {
  const isBot = agentId !== undefined && options.db !== undefined && getGatewayAgent(options.db, agentId) !== null;
  return shellLeaseForBuild(options.credentials?.(), params, {
    runKey: runId,
    posture: params.toolPosture ?? "explicit",
    ...(isBot ? { botId: agentId } : {}),
  });
}
