/**
 * One owner's view of the server's background processes.
 *
 * The server holds one `BackgroundProcessService` for its whole life (`runtime.ts`), so a process
 * survives the agent that started it: a cached chat agent is evicted and rebuilt, a desk run ends.
 * An agent never gets that service itself. It gets a view of it that starts processes under its
 * owner's name and answers only for those, so a chat can neither see nor stop another chat's process.
 *
 * Ownership is the service's own `taskId`, set here on every start. It lives exactly as long as the
 * process record and needs no second table.
 */
import { Effect } from "effect";
import {
  MANAGE_PROCESSES_TOOL_NAME,
  type BackgroundProcessServiceApi,
  type BackgroundProcessStartResult,
  type StartBackgroundProcessRequest,
} from "@reactive-agents/tools";
import type { PolicyOptions } from "@reactive-agents/runtime";

/**
 * Who a process belongs to. The most lasting id decides: the chat session, else the bot (every run
 * of a saved agent shares its processes), else the desk run. All ids given are shown with the process.
 */
export interface ProcessOwner {
  readonly sessionId?: string;
  readonly botId?: string;
  readonly runId?: string;
}

/** The `taskId` an owner's processes run under, or `undefined` for an owner without any id. */
export function processOwnerKey(owner: ProcessOwner): string | undefined {
  if (owner.sessionId) return `chat:${owner.sessionId}`;
  if (owner.botId) return `bot:${owner.botId}`;
  if (owner.runId) return `run:${owner.runId}`;
  return undefined;
}

/**
 * `service` narrowed to the processes of `ownerKey`. An id that belongs to someone else gets the
 * service's own answer for an id that does not exist.
 *
 * @param onStarted - Called once per start, before the caller gets the result.
 */
export function ownedProcessView(
  service: BackgroundProcessServiceApi,
  ownerKey: string,
  onStarted: (started: BackgroundProcessStartResult, request: StartBackgroundProcessRequest) => void,
): BackgroundProcessServiceApi {
  const owns = (processId: string): Effect.Effect<boolean> =>
    service.list(ownerKey).pipe(Effect.map((own) => own.some((p) => p.processId === processId)));
  return {
    start: (request) => {
      const owned = { ...request, taskId: ownerKey };
      return service.start(owned).pipe(Effect.tap((started) => Effect.sync(() => onStarted(started, owned))));
    },
    list: () => service.list(ownerKey),
    getOutput: (processId, tailLines) =>
      owns(processId).pipe(Effect.flatMap((own) => (own ? service.getOutput(processId, tailLines) : Effect.succeed(undefined)))),
    stop: (processId) =>
      owns(processId).pipe(
        Effect.flatMap((own) =>
          own
            ? service.stop(processId)
            : Effect.succeed({ processId, stopped: false, message: `Unknown background process: ${processId}` }),
        ),
      ),
    stopAll: () =>
      service.list(ownerKey).pipe(
        Effect.flatMap((own) =>
          Effect.forEach(
            own.filter((p) => p.status === "running"),
            (p) => service.stop(p.processId),
            { concurrency: "unbounded" },
          ),
        ),
        Effect.map((results) => results.filter((r) => r.stopped).length),
      ),
  };
}

/**
 * `policy` with `manage-processes` allowed. The tool declares no effect, so a posture's gate would
 * hold or deny even its `list`; it only ever reaches the agent's own processes.
 */
export function allowProcessControl(policy: PolicyOptions): PolicyOptions {
  return {
    ...policy,
    tools: {
      ...policy.tools,
      rules: { ...policy.tools?.rules, [MANAGE_PROCESSES_TOOL_NAME]: { action: "allow" } },
    },
  };
}
