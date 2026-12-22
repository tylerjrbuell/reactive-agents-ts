import { Effect, Schema } from "effect";
import type { ToolDefinition } from "../types.js";
import { ToolExecutionError } from "../errors.js";

/** Name of the `manage-agents` tool. */
export const MANAGE_AGENTS_TOOL_NAME = "manage-agents";

/** Default `await` wait, in milliseconds. */
export const MANAGE_AGENTS_DEFAULT_TIMEOUT_MS = 60_000;
/** Largest `await` wait, in milliseconds. */
export const MANAGE_AGENTS_MAX_TIMEOUT_MS = 300_000;

/**
 * What `spawn-agent` / `spawn-agents` return for a task started with
 * `background: true`: the child is running, and `childId` is the id to pass to
 * `manage-agents`. This is one of only two places the model sees a child id (the
 * other is `manage-agents` output); blocking spawn results still hide it.
 */
export interface BackgroundSpawnResult {
  readonly childId: string;
  readonly name: string;
  readonly status: "running";
  /** The step the model must take next; build it with {@link backgroundNextStep}. */
  readonly next: string;
}

/**
 * True when `value` is a {@link BackgroundSpawnResult}: a string `childId`,
 * `status` exactly `"running"`, and a string `next`. A blocking `SubAgentResult`
 * (which has no `status`) is not one.
 */
export const isBackgroundSpawnResult = (value: unknown): value is BackgroundSpawnResult => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.childId === "string" && v.status === "running" && typeof v.next === "string";
};

/**
 * The fixed `next` text for a background spawn result: tells the model the child
 * is running and that it will report back automatically when done.
 */
export const backgroundNextStep = (childId: string): string =>
  `Running in the background (id: ${childId}). It will report back automatically when finished — do NOT poll or await it. Finish your turn when you have no more work, or use manage-agents to steer or stop it if needed.`;

/** The control actions advertised to models on `manage-agents`. */
export const MANAGE_AGENTS_PUBLIC_ACTIONS = ["list", "steer", "continue", "stop"] as const;

/** All actions `manage-agents` accepts (includes legacy `await` for backward compatibility). */
export const MANAGE_AGENTS_ACTIONS = ["list", "steer", "continue", "stop", "await"] as const;
export type ManageAgentsAction = (typeof MANAGE_AGENTS_ACTIONS)[number];

/**
 * Validated `manage-agents` arguments. `steer` and `continue` always carry
 * `message`; `continue` also requires `id` (or unique child name) and accepts
 * optional `background`; `timeoutMs` is set only for `await` and always within bounds.
 */
export type ManageAgentsArgs =
  | { readonly action: "list" }
  | { readonly action: "steer"; readonly id?: string; readonly message: string }
  | { readonly action: "continue"; readonly id: string; readonly message: string; readonly background?: boolean }
  | { readonly action: "stop"; readonly id?: string; readonly reason?: string }
  | { readonly action: "await"; readonly id?: string; readonly timeoutMs: number };

/**
 * The handler the runtime injects. tools stays free of runtime imports; the
 * runtime closes over the parent run's own children, so only those are reachable.
 */
export type ManageAgentsHandler = (args: ManageAgentsArgs) => Effect.Effect<unknown, Error>;

const NonEmpty = Schema.String.pipe(Schema.minLength(1));

const ManageAgentsInput = Schema.Union(
  Schema.Struct({ action: Schema.Literal("list") }),
  Schema.Struct({ action: Schema.Literal("steer"), id: Schema.optional(NonEmpty), message: NonEmpty }),
  Schema.Struct({
    action: Schema.Literal("continue"),
    id: NonEmpty,
    message: NonEmpty,
    background: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ action: Schema.Literal("stop"), id: Schema.optional(NonEmpty), reason: Schema.optional(Schema.String) }),
  Schema.Struct({
    action: Schema.Literal("await"),
    id: Schema.optional(NonEmpty),
    timeoutMs: Schema.optional(
      Schema.Finite.pipe(Schema.between(1, MANAGE_AGENTS_MAX_TIMEOUT_MS)),
    ),
  }),
);

/**
 * Normalize raw model arguments before schema decoding: trims whitespace on
 * string fields, lowercases `action`, and treats blank optional `id`/`reason`
 * as omitted so blank `id` on `await` awaits all children and blank `id` on
 * `steer`/`stop` reaches the handler's live-id guidance.
 */
function normalizeRawManageAgentsInput(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const raw = input as Record<string, unknown>;
  const out: Record<string, unknown> = { ...raw };
  if (typeof raw.action === "string") {
    out.action = raw.action.trim().toLowerCase();
  }
  if (typeof raw.id === "string") {
    const trimmed = raw.id.trim();
    if (trimmed.length > 0) out.id = trimmed;
    else delete out.id;
  }
  if (typeof raw.message === "string") {
    out.message = raw.message.trim();
  }
  if (typeof raw.reason === "string") {
    const trimmed = raw.reason.trim();
    if (trimmed.length > 0) out.reason = trimmed;
    else delete out.reason;
  }
  return out;
}

/**
 * Validate raw model arguments into {@link ManageAgentsArgs}. Unknown fields are
 * ignored; an unknown action, a `steer` without `message`, or a `timeoutMs`
 * outside 1..300000 fails with a `ToolExecutionError` the model can read.
 */
export const parseManageAgentsArgs = (
  input: unknown,
): Effect.Effect<ManageAgentsArgs, ToolExecutionError> =>
  Schema.decodeUnknown(ManageAgentsInput, { onExcessProperty: "ignore" })(normalizeRawManageAgentsInput(input)).pipe(
    Effect.map((v): ManageAgentsArgs =>
      v.action === "await"
        ? { ...v, timeoutMs: v.timeoutMs ?? MANAGE_AGENTS_DEFAULT_TIMEOUT_MS }
        : v,
    ),
    Effect.mapError(
      (e) =>
        new ToolExecutionError({
          message:
            `Invalid manage-agents arguments: action must be one of ${MANAGE_AGENTS_PUBLIC_ACTIONS.join(", ")}; ` +
            `steer needs a non-empty message; continue needs id and a non-empty message.`,
          toolName: MANAGE_AGENTS_TOOL_NAME,
          input,
          cause: e,
        }),
    ),
  );

/**
 * Wrap an injected {@link ManageAgentsHandler} as a tool handler: validates the
 * model's arguments first, then delegates. Same injection pattern as the spawn
 * tools, so the runtime registers the result against `createManageAgentsTool()`.
 */
export const createManageAgentsHandler =
  (handler: ManageAgentsHandler) =>
  (input: Record<string, unknown>): Effect.Effect<unknown, Error> =>
    parseManageAgentsArgs(input).pipe(Effect.flatMap(handler));

/** The `manage-agents` tool definition: control-only tool for this run's sub-agents. */
export const createManageAgentsTool = (): ToolDefinition => ({
  name: MANAGE_AGENTS_TOOL_NAME,
  description:
    "Manage the sub-agents you started in this run. " +
    "Background agents report back automatically when done — never poll or await them; " +
    "use manage-agents to list, steer, continue, or stop an agent. " +
    "To follow up, fix gaps, or reprompt a finished sub-agent, use manage-agents({ action: \"continue\", id, message }) " +
    "instead of spawning a duplicate worker from scratch; use action \"steer\" to redirect a currently running sub-agent live. " +
    "list: show all sub-agents (id, name, status, task, elapsedMs, done). " +
    "steer: send a message (id, message) a running child reads at its next iteration. " +
    "continue: resume a finished child (id or unique name, message, optional background) with its retained history. " +
    "stop: end one running child (id, optional reason). " +
    "Only your own children are reachable.",
  parameters: [
    {
      name: "action",
      type: "string" as const,
      description: "What to do: list, steer, continue, or stop.",
      required: true,
      enum: [...MANAGE_AGENTS_PUBLIC_ACTIONS],
    },
    {
      name: "id",
      type: "string" as const,
      description: "Child id (from list or a background spawn; unique name also accepted for continue). Needed for steer, continue, and stop.",
      required: false,
    },
    {
      name: "message",
      type: "string" as const,
      description: "steer/continue only, required: the message to send to a running child (steer) or follow-up prompt for a finished child (continue).",
      required: false,
    },
    {
      name: "background",
      type: "boolean" as const,
      description: "continue only, optional: true to run the continuation in the background (reports back automatically); default false (blocking).",
      required: false,
    },
    {
      name: "reason",
      type: "string" as const,
      description: "stop only, optional: why the child is being stopped.",
      required: false,
    },
  ],
  returnType: "object" as const,
  category: "custom" as const,
  riskLevel: "medium" as const,
  timeoutMs: MANAGE_AGENTS_MAX_TIMEOUT_MS + 30_000,
  requiresApproval: false,
  source: "function" as const,
});
