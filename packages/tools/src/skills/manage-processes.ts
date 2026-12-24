/**
 * Control-only `manage-processes` tool for background commands started via
 * `shell-execute` with `background: true`. Deliberately omits any `await`
 * polling action. Nothing tells the model that a process finished: it reads
 * the status with `list` or `output`.
 */
import { Effect, Schema } from "effect";
import type { ToolDefinition } from "../types.js";
import { ToolExecutionError } from "../errors.js";
import type {
  BackgroundProcessOutput,
  BackgroundProcessServiceApi,
  BackgroundProcessSnapshot,
  StopBackgroundProcessResult,
} from "../execution/background-process-service.js";

/** Name of the `manage-processes` control tool. */
export const MANAGE_PROCESSES_TOOL_NAME = "manage-processes";

/** Actions supported by `manage-processes` (control-only; no polling/await). */
export const MANAGE_PROCESSES_ACTIONS = ["list", "output", "stop"] as const;
export type ManageProcessesAction = (typeof MANAGE_PROCESSES_ACTIONS)[number];

/** Validated arguments for `manage-processes`. */
export type ManageProcessesArgs =
  | { readonly action: "list" }
  | { readonly action: "output"; readonly processId: string; readonly tailLines?: number }
  | { readonly action: "stop"; readonly processId: string };

/** Backing operations injected into {@link createManageProcessesHandler}. */
export interface ManageProcessesBackend {
  readonly list: () => Effect.Effect<readonly BackgroundProcessSnapshot[]>;
  readonly output: (
    processId: string,
    tailLines?: number,
  ) => Effect.Effect<BackgroundProcessOutput | undefined>;
  readonly stop: (processId: string) => Effect.Effect<StopBackgroundProcessResult>;
}

const NonEmpty = Schema.String.pipe(Schema.minLength(1));

const ManageProcessesInput = Schema.Union(
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({
    action: Schema.Literal("output"),
    processId: NonEmpty,
    tailLines: Schema.optional(Schema.Finite.pipe(Schema.between(1, 200))),
  }),
  Schema.Struct({
    action: Schema.Literal("stop"),
    processId: NonEmpty,
  }),
);

function normalizeRawInput(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const raw = input as Record<string, unknown>;
  const out: Record<string, unknown> = { ...raw };
  if (typeof raw.action === "string") {
    out.action = raw.action.trim().toLowerCase();
  }
  if (typeof raw.processId === "string") {
    out.processId = raw.processId.trim();
  }
  return out;
}

/**
 * Validate raw tool arguments into {@link ManageProcessesArgs}.
 */
export const parseManageProcessesArgs = (
  input: unknown,
): Effect.Effect<ManageProcessesArgs, ToolExecutionError> =>
  Schema.decodeUnknown(ManageProcessesInput, { onExcessProperty: "ignore" })(
    normalizeRawInput(input),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new ToolExecutionError({
          message:
            `Invalid manage-processes arguments: action must be one of ${MANAGE_PROCESSES_ACTIONS.join(", ")}; ` +
            `output and stop require a non-empty processId.`,
          toolName: MANAGE_PROCESSES_TOOL_NAME,
          input,
          cause,
        }),
    ),
  );

/**
 * Create a tool handler for `manage-processes` from a {@link ManageProcessesBackend}.
 */
export const createManageProcessesHandler =
  (backend: ManageProcessesBackend) =>
  (input: Record<string, unknown>): Effect.Effect<unknown, ToolExecutionError> =>
    parseManageProcessesArgs(input).pipe(
      Effect.flatMap((args): Effect.Effect<unknown, never> => {
        if (args.action === "list") {
          return backend.list().pipe(
            Effect.map((processes) => ({ processes })),
          );
        }
        if (args.action === "output") {
          return backend.output(args.processId, args.tailLines).pipe(
            Effect.map((out) =>
              out ?? {
                executed: false,
                success: false,
                error: `Unknown background process: ${args.processId}`,
              },
            ),
          );
        }
        return backend.stop(args.processId);
      }),
    );

/**
 * Build a `manage-processes` tool handler directly from a {@link BackgroundProcessServiceApi}.
 */
export const makeManageProcessesHandlerFromService = (
  service: BackgroundProcessServiceApi,
  taskId?: string,
) =>
  createManageProcessesHandler({
    list: () => service.list(taskId),
    output: (processId, tailLines) => service.getOutput(processId, tailLines),
    stop: (processId) => service.stop(processId),
  });

/**
 * Tool definition for `manage-processes`. Control-only surface with no `await` polling.
 */
export const createManageProcessesTool = (): ToolDefinition => ({
  name: MANAGE_PROCESSES_TOOL_NAME,
  description:
    "Manage background commands started with shell-execute (background: true). " +
    "You are not notified when one finishes: its status in list or output says so. " +
    "Use list to inspect running/recent processes, output to read recent stdout/stderr lines, " +
    "or stop to terminate a running process cleanly.",
  parameters: [
    {
      name: "action",
      type: "string" as const,
      description: "Control action: list, output, or stop.",
      required: true,
      enum: [...MANAGE_PROCESSES_ACTIONS],
    },
    {
      name: "processId",
      type: "string" as const,
      description: "Process ID returned by shell-execute (required for output and stop).",
      required: false,
    },
    {
      name: "tailLines",
      type: "number" as const,
      description: "Maximum recent lines to return for output (1-200).",
      required: false,
    },
  ],
  returnType: "object",
  category: "system",
  riskLevel: "low",
  timeoutMs: 15_000,
  requiresApproval: false,
  source: "builtin",
});
