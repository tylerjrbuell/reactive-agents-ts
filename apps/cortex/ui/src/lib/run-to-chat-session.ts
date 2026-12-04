/**
 * "Continue in chat" from the run view (Bench spec section 8, owner decision 5;
 * it replaces the run view's old Chat tab).
 *
 * A run that a chat session started opens that session. Any other run becomes a
 * new chat session: `POST /api/chat/sessions` with the run's recorded agent
 * config (its launch snapshot, `launchParams`), `runId` so the chat agent gets
 * the run as context, and `seedTurns` holding the run's task and final answer
 * (`seedTurns` takes plain `{ role, content }` pairs, so the seeded answer
 * carries no trace; the run view keeps it). Pure: the caller does the fetch and
 * the navigation.
 *
 * A run of a saved agent (gateway or Lab) instead binds the chat to that agent:
 * the body carries its `agentId` and the server builds the session from the
 * agent's full saved config, so the chat behaves as the agent (the header shows
 * the binding; Detach makes it a plain chat).
 *
 * A run with no launch snapshot (reported by an external process) inherits what its run-started
 * config records (provider, model, max iterations, strategy); `report` names the rest as defaults.
 */
import {
  chatConfigFromRunStarted,
  runStartedReport,
  snapshotReport,
  unrecordedReport,
  type ChatConfigReport,
} from "./run-chat-config.js";
import type { SnapshotChatConfig } from "./run-snapshot-chat-config.js";

/** One seeded chat turn (`ChatSessionConfigBody.seedTurns`). */
export interface SeedTurn {
  readonly role: "user" | "assistant";
  readonly content: string;
}

/** What the run view knows about a run, for continuing it in chat. */
export interface RunChatSource {
  readonly runId: string;
  /** The run's title (`runTitleOf`): the new session's name. */
  readonly title: string;
  /** The task the run was given (`AgentStarted.task`, else the launch prompt). */
  readonly task?: string;
  /** The run's final answer; empty when it produced none. */
  readonly answer?: string;
  /** Provider and model the run reported (vitals), used when no snapshot names them. */
  readonly provider?: string;
  readonly model?: string;
  /** The run-started config (`AgentStarted.config`): the only config record of an externally reported run. */
  readonly startedConfig?: unknown;
  /**
   * The run's config snapshot (`AgentStarted.config.snapshot`) read into chat fields
   * (`loadSnapshotChatConfig`). Wins over the run-started summary; a launch snapshot or a saved agent wins over it.
   */
  readonly snapshotChat?: SnapshotChatConfig;
  /** The user confirmed that the snapshot's withheld capability groups (`snapshotChat.withheld`) may reach the chat. */
  readonly grantExternalCapabilities?: boolean;
  /** The run's resolved strategy (`RunState.strategy`); the run-started config does not carry it. */
  readonly strategy?: string;
  /** The run's stored launch config (`GET /api/runs/:runId` `launchParams`). */
  readonly launchParams?: Readonly<Record<string, unknown>> | null;
  /** The chat session that started the run, when it still exists. */
  readonly chatSessionId?: string;
  /**
   * The saved agent (gateway or Lab) that ran this: its id (the run's `agentId`) and name
   * (`agentRecordName`). The chat is then bound to it and built from its saved config.
   */
  readonly savedAgent?: { readonly agentId: string; readonly name: string };
}

/** Chat defaults (Settings) for a run that recorded neither a snapshot nor a provider. */
export interface ChatDefaults {
  readonly provider?: string;
  readonly model?: string;
}

/** Body for `POST /api/chat/sessions`. */
export type ChatSessionCreateBody = Readonly<Record<string, unknown>> & {
  readonly name: string;
  readonly runId: string;
  /** Set for a saved agent's run: the server starts the session from that agent's saved config. */
  readonly agentId?: string;
  readonly seedTurns?: readonly SeedTurn[];
};

/** What "Continue in chat" does for a run. */
export type RunChatPlan =
  | { readonly kind: "open"; readonly sessionId: string }
  | {
      readonly kind: "create";
      readonly body: ChatSessionCreateBody;
      /** False when the run stored no launch snapshot: the session runs on chat defaults (toast it). */
      readonly configRecorded: boolean;
      /** What the chat inherited and which fields fell back to defaults (and why). */
      readonly report: ChatConfigReport;
      /** Labels of the capability groups the run's snapshot holds that were NOT put in the body (ask the user, then plan again with `grantExternalCapabilities`). */
      readonly withheld: readonly string[];
    };

/**
 * Launch-only inputs of a desk run (`RunConfigBody` beyond the shared agent
 * config): the prompt is seeded as a turn instead, the rest has no chat meaning.
 * The chat route drops any other key its body schema does not know.
 */
const RUN_ONLY_KEYS: ReadonlySet<string> = new Set(["prompt", "agentName", "variables", "variableValues"]);

const NAME_MAX = 60;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** The agent config a chat session gets from a run's launch snapshot (run-only keys removed). */
export function chatConfigFromLaunch(launch: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(launch)) {
    if (RUN_ONLY_KEYS.has(k) || v === undefined || v === null) continue;
    out[k] = v;
  }
  return out;
}

/**
 * The seeded exchange: the task as the user turn and the answer as the reply.
 * Nothing is seeded without an answer (a lone question would read as unanswered;
 * `runId` still gives the chat agent the run as context).
 */
export function seedTurnsOf(task: string | undefined, answer: string | undefined): readonly SeedTurn[] {
  const a = answer?.trim();
  if (!a) return [];
  const t = task?.trim();
  return t ? [{ role: "user", content: t }, { role: "assistant", content: a }] : [{ role: "assistant", content: a }];
}

/** Plan "Continue in chat" for a run. */
export function runToChatSession(run: RunChatSource, defaults: ChatDefaults = {}): RunChatPlan {
  if (run.chatSessionId) return { kind: "open", sessionId: run.chatSessionId };

  const launch = run.launchParams ?? undefined;
  // A saved agent's run binds the chat to the agent: the server reads the agent's FULL saved config
  // (persona, memory, guardrails, MCP servers, skills...), so nothing is projected here and the
  // run's recorded provider and model never override it.
  const bound = run.savedAgent !== undefined;
  // An externally reported run has no launch snapshot: its run-started config is the only record.
  // The run's config snapshot, when it has one, replaces that summary.
  const snap = !bound && !launch ? run.snapshotChat : undefined;
  const started = !bound && !launch && !snap ? chatConfigFromRunStarted(run.startedConfig, run.strategy) : undefined;
  const config: Record<string, unknown> =
    launch && !bound ? chatConfigFromLaunch(launch) : snap ? { ...snap.config } : { ...(started?.config ?? {}) };
  const task = run.task ?? (launch ? str(launch.prompt) : undefined);
  // Provider and model travel as a pair from one source: the snapshot, else what the run reported, else the chat defaults.
  const pair = bound
    ? { provider: undefined, model: undefined }
    : str(config.provider)
      ? { provider: str(config.provider), model: str(config.model) }
      : str(run.provider)
        ? { provider: str(run.provider), model: str(run.model) }
        : { provider: str(defaults.provider), model: str(defaults.model) };
  const { provider, model } = pair;
  const seedTurns = seedTurnsOf(task, run.answer);
  const name = run.title.length > NAME_MAX ? `${run.title.slice(0, NAME_MAX - 1).trimEnd()}…` : run.title;

  // A snapshot of a run Cortex did not start: its capability-widening groups join the body only once confirmed.
  const held = snap?.withheld ?? [];
  const granted = held.length > 0 && run.grantExternalCapabilities === true;
  const grant: Record<string, unknown> = granted ? Object.assign({}, ...held.map((g) => g.config), { confirmExternalRunCapabilities: true }) : {};
  const withheldLabels = granted ? [] : held.map((g) => g.label);

  const body: ChatSessionCreateBody = {
    ...config,
    ...grant,
    name,
    runId: run.runId,
    ...(run.savedAgent ? { agentId: run.savedAgent.agentId } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(seedTurns.length > 0 ? { seedTurns } : {}),
  };
  const providerFromDefaults = !bound && !str(config.provider) && !str(run.provider);
  const carried = [...Object.keys(config), ...(config.provider === undefined && provider && !providerFromDefaults ? ["provider", "model"] : [])];
  const report: ChatConfigReport = bound
    ? snapshotReport("saved-agent", ["saved agent config"])
    : launch
      ? snapshotReport("snapshot", carried)
      : snap
        ? snapshotChatReport(snap, withheldLabels)
        : started && Object.keys(started.config).length > 0
        ? runStartedReport({ config: started.config, notRestorable: started.notRestorable }, providerFromDefaults)
        : unrecordedReport(carried, providerFromDefaults);
  return { kind: "create", body, configRecorded: bound || launch !== undefined || snap !== undefined, report, withheld: withheldLabels };
}

/** Snapshot report; each withheld group is named as defaulted (and not as inherited) with the reason. */
function snapshotChatReport(snap: SnapshotChatConfig, withheld: readonly string[]): ChatConfigReport {
  if (withheld.length === 0) return { source: "snapshot", inherited: snap.inherited, defaulted: snap.defaulted };
  const owned: Readonly<Record<string, string>> = { "MCP servers": "MCP", workspace: "workspace", "system prompt": "prompt" };
  const dropped = new Set(withheld.map((l) => owned[l]).filter((l): l is string => l !== undefined));
  return {
    source: "snapshot",
    inherited: snap.inherited.filter((l) => !dropped.has(l)),
    defaulted: [
      ...snap.defaulted.filter((d) => !dropped.has(d.field)),
      ...withheld.map((field) => ({ field, reason: "another process reported this run: it widens what the chat can do, so it was not carried over" })),
    ],
  };
}
