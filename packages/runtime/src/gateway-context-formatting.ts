import { HISTORY_BLOCK_MARKER } from "@reactive-agents/reasoning";
import type { ChatMessage } from "./chat.js";
import { healShapedAssistantTurns } from "./chat/history-hygiene.js";
import type { AgentResult } from "./builder/types.js";
import type { ChatTurnEvent } from "@reactive-agents/core";
import type { ChatEngine } from "./chat/engine.js";
import { taskInputText, type TaskInput } from "./agent/task-input.js";
import { stampCurrentTurn, stampSessionHistory } from "./agent/gateway-current-turn.js";
import { historyToSessionMessages } from "./agent/history-seed.js";
import { GatewayTurnNotDelivered, isGatewayTurnNotDelivered } from "./chat/engine-errors.js";

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_TURNS = 40;
const MAX_CHARS = 8_000;
const MAX_EPISODE_CONTENT = 300;

// ─── Pure Utilities ───────────────────────────────────────────────────────────

/**
 * Window conversation history to at most `maxTurns` turns and `maxChars`
 * total. Drops oldest turns first. The full history is preserved for
 * persistence — this only affects what gets injected into the LLM
 * instruction.
 *
 * `maxTurns`/`maxChars` default to the module's MAX_TURNS/MAX_CHARS
 * constants, so every pre-existing call site (gateway chat context) is
 * byte-identical. Judgment Phase D's `includeContext` option is the first
 * caller to override `maxTurns` (via `messageWindow`) — it reuses this exact
 * trimming algorithm rather than re-deriving a second windowing scheme.
 */
export function applyHistoryWindow(
  history: readonly ChatMessage[],
  maxTurns: number = MAX_TURNS,
  maxChars: number = MAX_CHARS,
): ChatMessage[] {
  let windowed = history.slice(-maxTurns);
  let totalChars = windowed.reduce((sum, m) => sum + m.content.length, 0);
  while (windowed.length > 0 && totalChars > maxChars) {
    totalChars -= windowed[0]!.content.length;
    windowed = windowed.slice(1);
  }
  return windowed;
}

/**
 * Caller-supplied summarizer for turns dropped by history windowing.
 *
 * Receives the dropped turns (oldest-to-newest, the exact prefix of `history`
 * that fell outside the `MAX_TURNS`/`MAX_CHARS` window) and returns summary
 * text. The framework owns the windowing decision and the splice mechanics —
 * this callback owns domain content only (e.g. an LLM call, a template, a
 * running "story so far" string). No summarization prompt or LLM call is
 * baked into the framework itself.
 */
export type HistoryOverflowHandler = (
  dropped: readonly ChatMessage[],
) => Promise<string>;

/**
 * Window conversation history like {@link applyHistoryWindow}, but when
 * `onOverflow` is supplied and turns would be dropped, fold those turns into
 * a synthetic leading turn — `{ role: "assistant", content: "Summary of
 * earlier conversation: ${summary}" }` — instead of silently discarding them.
 *
 * Without `onOverflow` (or when nothing overflows), behavior is identical to
 * `applyHistoryWindow`: no synthetic turn, no handler call.
 */
export async function applyHistoryWindowWithOverflow(
  history: readonly ChatMessage[],
  onOverflow?: HistoryOverflowHandler,
): Promise<ChatMessage[]> {
  const windowed = applyHistoryWindow(history);
  if (!onOverflow) return windowed;

  const droppedCount = history.length - windowed.length;
  if (droppedCount <= 0) return windowed;

  const dropped = history.slice(0, droppedCount);
  const summary = await onOverflow(dropped);
  const summaryTurn: ChatMessage = {
    role: "assistant",
    content: `Summary of earlier conversation: ${summary}`,
    timestamp: dropped[dropped.length - 1]!.timestamp,
  };
  return [summaryTurn, ...windowed];
}

/**
 * Format a windowed history slice as a labeled conversation block. Shaped
 * (failed tool-call) assistant rows from contaminated histories render as a
 * neutral placeholder, so replay never re-feeds raw call JSON to the model.
 */
export function formatHistoryBlock(history: readonly ChatMessage[]): string {
  if (history.length === 0) return "";
  const lines = healShapedAssistantTurns(history).map((m) =>
    m.role === "user" ? `User: ${m.content}` : `Assistant: ${m.content}`,
  );
  return `${HISTORY_BLOCK_MARKER}\n${lines.join("\n")}`;
}

/**
 * Format recent episodic entries as a gateway activity block.
 */
export function formatEpisodicContext(
  episodes: readonly { eventType?: string; content?: string }[],
): string {
  if (episodes.length === 0) return "";
  const lines = episodes.map((e) => {
    const tag = e.eventType ?? "episodic";
    const body = String(e.content ?? "").slice(0, MAX_EPISODE_CONTENT);
    return `[${tag}] ${body}`;
  });
  return `--- Recent gateway activity ---\n${lines.join("\n")}`;
}

/**
 * How the model must complete a gateway channel turn: call an MCP outbound
 * message tool from the server that raised the event. No Signal/Telegram (or
 * other vendor) tool names — those differ per MCP; the model picks the right
 * tool from its registered list using that MCP server's tool name prefix.
 */
export function channelOutboundToolGuidance(params: {
  readonly mcpServer: string;
  readonly sender: string;
  /**
   * The message came from a native `ChannelAdapter` (event carries `adapterId`), not an MCP server.
   * Such an adapter exposes no outbound tool, so the "call a send tool" instruction would only make
   * the model hunt for one that does not exist; the guidance is empty.
   */
  readonly adapterBacked?: boolean;
}): string {
  if (params.adapterBacked === true) return "";
  const server = params.mcpServer.trim() || "messaging";
  const prefix = `${server}/`;
  return (
    `You MUST deliver your reply on this channel by calling a tool that sends an outbound message. ` +
    `Choose a tool whose name starts with "${prefix}" and whose documented purpose is to send, post, DM, or reply to a user or chat. ` +
    `Pass "${params.sender}" as the argument value that identifies this conversation partner (recipient, chat id, user id, peer, thread, etc. — use the parameter name required by that tool). ` +
    `Do not end your turn without such a tool call. ` +
    `If you need multiple steps, call it first with a brief acknowledgement, then again with your final answer.`
  );
}

/**
 * Build the full enriched instruction sent to executeEvent().
 * Stacks: episodic context → (optional history block) → behavioral nudge → user message.
 */
export function buildEnrichedInstruction(params: {
  sender: string;
  platform: string;
  mcpServer: string;
  message: string;
  /** A pre-rendered history block to inline. The gateway chat path leaves it out: prior turns ride the run structurally. */
  historyBlock?: string;
  episodicBlock: string;
  /** See {@link channelOutboundToolGuidance}. */
  adapterBacked?: boolean;
}): string {
  const parts: string[] = [];
  if (params.episodicBlock) parts.push(params.episodicBlock);
  if (params.historyBlock) parts.push(params.historyBlock);

  const guidance = channelOutboundToolGuidance({
    mcpServer: params.mcpServer,
    sender: params.sender,
    ...(params.adapterBacked === true ? { adapterBacked: true } : {}),
  });
  parts.push(
    `You are in a live conversation with ${params.sender} on ${params.platform}.\n\n` +
      `User: ${params.message}` +
      (guidance === "" ? "" : `\n\n${guidance}`),
  );
  return parts.join("\n\n");
}

// ─── GatewayChatManager ───────────────────────────────────────────────────────

/** Dependencies injected by start() — all async, no Effect required at this layer. */
export interface GatewayChatManagerDeps {
  readonly agentId: string;
  readonly sessionTtlDays: number;
  readonly executeEvent: (event: unknown, source: string, instruction: string) => Promise<string | undefined>;
  readonly logEpisode: (entry: {
    id: string;
    agentId: string;
    date: string;
    content: string;
    eventType: string;
    createdAt: Date;
    metadata: Record<string, unknown>;
  }) => Promise<void>;
  readonly saveSession: (input: {
    sessionId: string;
    agentId: string;
    messages: ChatMessage[];
  }) => Promise<void>;
  readonly findById: (sessionId: string) => Promise<{ messages: ChatMessage[] } | null>;
  readonly getRecentEpisodes: (agentId: string, limit: number) => Promise<readonly { eventType?: string; content?: string }[]>;
  readonly cleanup: (ttlDays: number) => Promise<number>;
  /** Optional ChatTurn publication port — when wired, the delegated engine publishes canonical-id ChatTurn pairs. */
  readonly publishTurn?: (turn: ChatTurnEvent) => Promise<void>;
}

export class GatewayChatManager {
  private readonly histories = new Map<string, ChatMessage[]>();
  private readonly engines = new Map<string, ChatEngine>();
  private readonly currentEvents = new Map<string, unknown>();
  private readonly currentPlatforms = new Map<string, string>();
  private lastPruneAt = 0;

  constructor(private readonly deps: GatewayChatManagerDeps) {}

  private sessionKey(senderId: string): string {
    return `gateway-chat-${this.deps.agentId}-${senderId}`;
  }

  private async ensureEngine(sender: string): Promise<ChatEngine> {
    const existing = this.engines.get(sender);
    if (existing) return existing;
    const { ChatEngine } = await import("./chat/engine.js");
    const sessionId = `sess_gateway_${this.deps.agentId}_${sender}`;
    const loadHistory = async (_sid: string): Promise<readonly ChatMessage[]> => {
      const canonical = await this.deps.findById(sessionId);
      if (canonical) return canonical.messages;
      const legacyKey = `gateway-chat-${this.deps.agentId}-${sender}`;
      const legacy = await this.deps.findById(legacyKey);
      return legacy?.messages ?? [];
    };
    const runTask = async (
      input: TaskInput,
      opts: { history: readonly ChatMessage[]; maxIterations?: number },
    ): Promise<AgentResult> => {
      const gwEvent = stampSessionHistory(this.currentEvents.get(sender), historyToSessionMessages(opts.history));
      const platform = this.currentPlatforms.get(sender) ?? "";
      let output: string | undefined;
      try {
        output = await this.deps.executeEvent(gwEvent, "channel", taskInputText(input));
      } catch {
        output = undefined;
      }
      // `undefined` is the executeEvent contract for "the run failed / was dropped": its text
      // (a failed run's reasoning, a placeholder, an error string) is never a reply, so it must
      // not reach the stored history. The throw ends `engine.turn` before it records anything.
      if (output === undefined || output.trim() === "") {
        throw new GatewayTurnNotDelivered({ platform, message: "the run produced no deliverable reply" });
      }
      return {
        output,
        success: true,
        taskId: "gateway",
        agentId: this.deps.agentId,
        metadata: {
          duration: 0,
          cost: 0,
          tokensUsed: 0,
          stepsCount: 0,
          toolCalls: [],
          reasoningSteps: [],
          scratchpad: {},
        },
      };
    };
    const saveHistory = async (sid: string, messages: readonly ChatMessage[]): Promise<void> => {
      await this.deps.saveSession({
        sessionId: sid,
        agentId: this.deps.agentId,
        messages: [...messages],
      });
    };
    const capabilities = {
      runTask,
      complete: async () => ({ message: "" }),
      publishTurn: this.deps.publishTurn
        ? async (turn: ChatTurnEvent) => {
            await this.deps.publishTurn!(turn);
          }
        : undefined,
      saveHistory,
      loadHistory,
    };
    const engine = new ChatEngine(capabilities, { sessionId });
    this.engines.set(sender, engine);
    return engine;
  }

  async getOrLoadHistory(senderId: string): Promise<ChatMessage[]> {
    if (this.histories.has(senderId)) {
      return this.histories.get(senderId)!;
    }
    const engine = this.engines.get(senderId);
    if (engine) {
      const history = engine.history();
      this.histories.set(senderId, history);
      return history;
    }
    const canonicalKey = `sess_gateway_${this.deps.agentId}_${senderId}`;
    let record = await this.deps.findById(canonicalKey);
    if (!record) {
      record = await this.deps.findById(this.sessionKey(senderId));
    }
    const history = record?.messages ?? [];
    this.histories.set(senderId, history);
    return history;
  }

  async handleMessage(
    sender: string,
    message: string,
    platform: string,
    mcpServer: string,
    gwEvent: unknown,
    adapterBacked = false,
  ): Promise<void> {
    const history = await this.getOrLoadHistory(sender);
    const engine = await this.ensureEngine(sender);

    const windowed = applyHistoryWindow(history);
    const episodes = await this.deps.getRecentEpisodes(this.deps.agentId, 8);

    const filtered = episodes.filter((e) => e.eventType !== "chat-turn");
    const episodicBlock = formatEpisodicContext(filtered);
    const instruction = buildEnrichedInstruction({
      sender,
      platform,
      mcpServer,
      message,
      episodicBlock,
      adapterBacked,
    });

    this.currentEvents.set(sender, stampCurrentTurn(gwEvent, { content: message, priorTurnCount: windowed.length }));
    this.currentPlatforms.set(sender, platform);

    let reply: Awaited<ReturnType<ChatEngine["turn"]>>;
    try {
      reply = await engine.turn(instruction, {
        useTools: true,
        recordUserText: message,
      });
    } catch (err) {
      // A failed turn leaves the stored conversation exactly as it was (and logs no episode).
      if (isGatewayTurnNotDelivered(err)) return;
      throw err;
    }

    this.histories.set(sender, engine.history());

    const now = new Date();
    await this.deps.logEpisode({
      id: `chat-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`,
      agentId: this.deps.agentId,
      date: now.toISOString().slice(0, 10),
      content: `${sender} (${platform}): ${message.slice(0, 200)} → ${String(reply.message).slice(0, 300)}`,
      eventType: "chat-turn",
      createdAt: now,
      metadata: { sender, platform },
    });
  }

  async pruneStaleSessions(): Promise<void> {
    const now = Date.now();
    if (now - this.lastPruneAt < 86_400_000) return;
    this.lastPruneAt = now;
    await this.deps.cleanup(this.deps.sessionTtlDays);
  }

  async dispose(): Promise<void> {
    this.histories.clear();
    this.engines.clear();
    this.currentEvents.clear();
    this.currentPlatforms.clear();
  }
}
