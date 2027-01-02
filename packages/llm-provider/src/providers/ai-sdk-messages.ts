import type { InputModality } from "../capabilities.js";
import {
  joinText,
  resolveParts,
  type ContentPolicy,
  type DegradedPart,
  type ImageWireRules,
  type ResolvedPart,
} from "../content-parts.js";
import { normalizeToolSchemaFor } from "../schema-utils.js";
import { relocateToolImages } from "../tool-result-images.js";
import type { ContentBlock, LLMMessage, ToolDefinition } from "../types.js";

// Vercel AI SDK `LanguageModelV3` / `LanguageModelV4` bridge: structural types
// and the message mapping. The types are declared here, not imported from
// `@ai-sdk/provider` optional peer, so the bridge compiles and runs without
// the AI SDK installed; real `LanguageModelV3`, `LanguageModelV4`, and
// `ProviderV4` instances are assignable to these structural types (pinned by
// tests/ai-sdk-bridge-types.test.ts against `@ai-sdk/provider`).

// ─── Structural AI SDK (spec v3 & v4) types ───

/** Token usage an AI SDK v3 or v4 language model reports; any count may be absent. */
export interface AiSdkUsage {
  readonly inputTokens: {
    readonly total?: number | undefined;
    readonly noCache?: number | undefined;
    readonly cacheRead?: number | undefined;
    readonly cacheWrite?: number | undefined;
  };
  readonly outputTokens: {
    readonly total?: number | undefined;
    readonly text?: number | undefined;
    readonly reasoning?: number | undefined;
  };
}

/** Token usage an AI SDK v3 model reports (identical shape to v4). */
export type AiSdkUsageV3 = AiSdkUsage;

/** Token usage an AI SDK v4 model reports (identical shape to v3). */
export type AiSdkUsageV4 = AiSdkUsage;

/** Unified finish reason kind across AI SDK v3 and v4. */
export type AiSdkFinishReasonKind =
  | "stop"
  | "length"
  | "content-filter"
  | "tool-calls"
  | "error"
  | "interrupted"
  | "other";

/** Why an AI SDK v3 model stopped (unified category + optional raw provider reason). */
export interface AiSdkFinishReasonV3 {
  readonly unified: "stop" | "length" | "content-filter" | "tool-calls" | "error" | "other";
  readonly raw?: string | undefined;
}

/** Why an AI SDK v4 model stopped (unified category + optional raw provider reason). */
export interface AiSdkFinishReasonV4 {
  readonly unified: AiSdkFinishReasonKind;
  readonly raw?: string | undefined;
}

/** Finish reason reported by either an AI SDK v3 or v4 language model. */
export type AiSdkFinishReason = AiSdkFinishReasonV3 | AiSdkFinishReasonV4;

// Each prompt type below is a strict subset of its corresponding spec so a
// value the bridge builds is valid for `LanguageModelV3CallOptions` (v3) or
// `LanguageModelV4CallOptions` (v4) (arrays are mutable because the specs' are).

/** A text part of a prompt message. */
export type AiSdkTextPart = { type: "text"; text: string };
/** A v3 file (image) part; `data` is base64 text or a URL. */
export type AiSdkFilePartV3 = { type: "file"; mediaType: string; data: string | URL };
/** Tagged file data union for v4 (`SharedV4FileData` subset). */
export type AiSdkFileDataV4 =
  | { type: "data"; data: string | Uint8Array }
  | { type: "url"; url: URL };
/** A v4 file (image) part; `data` uses the `SharedV4FileData` tagged union. */
export type AiSdkFilePartV4 = { type: "file"; mediaType: string; data: AiSdkFileDataV4 };
/** A file (image) part for either v3 or v4. */
export type AiSdkFilePart = AiSdkFilePartV3 | AiSdkFilePartV4;
/** An assistant tool call; `input` is the parsed arguments object. */
export type AiSdkToolCallPart = { type: "tool-call"; toolCallId: string; toolName: string; input: unknown };
/** A tool result, as text. */
export type AiSdkToolResultPart = {
  type: "tool-result";
  toolCallId: string;
  toolName: string;
  output: { type: "text"; value: string };
};

/** One AI SDK v3 prompt message. */
export type AiSdkPromptMessageV3 =
  | { role: "system"; content: string }
  | { role: "user"; content: Array<AiSdkTextPart | AiSdkFilePartV3> }
  | { role: "assistant"; content: Array<AiSdkTextPart | AiSdkToolCallPart> }
  | { role: "tool"; content: AiSdkToolResultPart[] };

/** One AI SDK v4 prompt message. */
export type AiSdkPromptMessageV4 =
  | { role: "system"; content: string }
  | { role: "user"; content: Array<AiSdkTextPart | AiSdkFilePartV4> }
  | { role: "assistant"; content: Array<AiSdkTextPart | AiSdkToolCallPart> }
  | { role: "tool"; content: AiSdkToolResultPart[] };

/** One AI SDK prompt message (v3 or v4). */
export type AiSdkPromptMessage = AiSdkPromptMessageV3 | AiSdkPromptMessageV4;

/** A function tool in an AI SDK call. */
export interface AiSdkFunctionTool {
  readonly type: "function";
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: object;
}

interface AiSdkCallOptionsBase {
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly stopSequences?: string[];
  readonly seed?: number;
  readonly tools?: AiSdkFunctionTool[];
  readonly toolChoice?: { readonly type: "auto" } | { readonly type: "required" };
  readonly abortSignal?: AbortSignal;
}

/** The subset of AI SDK v3 call options the bridge sends. */
export interface AiSdkCallOptionsV3 extends AiSdkCallOptionsBase {
  readonly prompt: AiSdkPromptMessageV3[];
}

/** The subset of AI SDK v4 call options the bridge sends. */
export interface AiSdkCallOptionsV4 extends AiSdkCallOptionsBase {
  readonly prompt: AiSdkPromptMessageV4[];
}

/** The subset of AI SDK call options the bridge sends (v3 or v4). */
export type AiSdkCallOptions = AiSdkCallOptionsV3 | AiSdkCallOptionsV4;

/** A content part an AI SDK model returns from `doGenerate`. */
export type AiSdkContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | {
      readonly type: "tool-call";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: string;
      readonly providerExecuted?: boolean;
    }
  | { readonly type: string };

/** Common non-finish parts of an AI SDK `doStream` stream (shared by v3 and v4). */
type AiSdkCommonStreamPart =
  | { readonly type: "text-delta"; readonly id: string; readonly delta: string }
  | { readonly type: "reasoning-delta"; readonly id: string; readonly delta: string }
  | {
      readonly type: "tool-call";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: string;
      readonly providerExecuted?: boolean;
    }
  | { readonly type: "error"; readonly error: unknown }
  | { readonly type: string };

/** A part of an AI SDK v3 `doStream` stream. */
export type AiSdkStreamPartV3 =
  | AiSdkCommonStreamPart
  | {
      readonly type: "finish";
      readonly usage: AiSdkUsage;
      readonly finishReason: AiSdkFinishReasonV3;
    };

/** A part of an AI SDK v4 `doStream` stream. */
export type AiSdkStreamPartV4 =
  | AiSdkCommonStreamPart
  | {
      readonly type: "finish";
      readonly usage: AiSdkUsage;
      readonly finishReason: AiSdkFinishReasonV4;
    };

/** A part of an AI SDK v3 or v4 `doStream` stream. */
export type AiSdkStreamPart = AiSdkStreamPartV3 | AiSdkStreamPartV4;

/**
 * A Vercel AI SDK v3 language model (`@ai-sdk/provider` v3 / AI SDK 6).
 */
export interface AiSdkLanguageModelV3 {
  readonly specificationVersion: "v3";
  /** Provider id, e.g. `"anthropic.messages"` or `"amazon-bedrock"`. */
  readonly provider: string;
  /** Provider-specific model id. */
  readonly modelId: string;
  doGenerate(options: AiSdkCallOptionsV3): PromiseLike<{
    readonly content: readonly AiSdkContent[];
    readonly finishReason: AiSdkFinishReasonV3;
    readonly usage: AiSdkUsage;
    readonly response?: { readonly modelId?: string };
  }>;
  doStream(options: AiSdkCallOptionsV3): PromiseLike<{ readonly stream: ReadableStream<AiSdkStreamPartV3> }>;
}

/**
 * A Vercel AI SDK v4 language model (`@ai-sdk/provider` v4 / AI SDK 7).
 */
export interface AiSdkLanguageModelV4 {
  readonly specificationVersion: "v4";
  /** Provider id, e.g. `"anthropic.messages"` or `"amazon-bedrock"`. */
  readonly provider: string;
  /** Provider-specific model id. */
  readonly modelId: string;
  doGenerate(options: AiSdkCallOptionsV4): PromiseLike<{
    readonly content: readonly AiSdkContent[];
    readonly finishReason: AiSdkFinishReasonV4;
    readonly usage: AiSdkUsage;
    readonly response?: { readonly modelId?: string };
  }>;
  doStream(options: AiSdkCallOptionsV4): PromiseLike<{ readonly stream: ReadableStream<AiSdkStreamPartV4> }>;
}

/**
 * A Vercel AI SDK v4 provider (`@ai-sdk/provider` v4 / AI SDK 7): a provider
 * factory whose `languageModel(modelId)` returns an `AiSdkLanguageModelV4`.
 */
export interface AiSdkProviderV4 {
  readonly specificationVersion: "v4";
  languageModel(modelId: string): AiSdkLanguageModelV4;
}

/**
 * A Vercel AI SDK language model (spec v3 or v4): what `bedrock("...")`,
 * `mistral("...")`, `azure("...")` and every other AI SDK provider factory
 * return. Pass it as `.withProvider("ai-sdk", { model })`.
 */
export type AiSdkLanguageModel = AiSdkLanguageModelV3 | AiSdkLanguageModelV4;

// ─── Message mapping ───

/** Input modalities the bridge declares: text and images (per-model gate applies). */
export const AI_SDK_INPUT_MODALITIES: readonly InputModality[] = ["text", "image"];

/** Images ride `file` parts on user messages; URLs pass through as `URL`. */
const AI_SDK_IMAGE_RULES: ImageWireRules = { url: true, roles: ["user"] };

const toolUseNames = (messages: readonly LLMMessage[]): Map<string, string> => {
  const names = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    for (const b of m.content) if (b.type === "tool_use") names.set(b.id, b.name);
  }
  return names;
};

type ImageResolvedPart = Extract<ResolvedPart, { readonly kind: "image" }>;

const toV3FilePart = (p: ImageResolvedPart): AiSdkFilePartV3 => ({
  type: "file",
  mediaType: p.source.media_type,
  data: p.source.type === "url" ? new URL(p.source.data) : p.source.data,
});

const toV4FilePart = (p: ImageResolvedPart): AiSdkFilePartV4 => ({
  type: "file",
  mediaType: p.source.media_type,
  data:
    p.source.type === "url"
      ? { type: "url", url: new URL(p.source.data) }
      : { type: "data", data: p.source.data },
});

const userParts = <F extends AiSdkFilePart>(
  parts: readonly ResolvedPart[],
  mapImage: (p: ImageResolvedPart) => F,
): Array<AiSdkTextPart | F> =>
  parts.map((p): AiSdkTextPart | F => {
    if (p.kind === "text") return { type: "text", text: p.text };
    if (p.kind === "audio") return { type: "text", text: "" };
    return mapImage(p);
  });

const buildAiSdkPrompt = <F extends AiSdkFilePart>(
  input: readonly LLMMessage[],
  systemPrompt: string | undefined,
  policy: ContentPolicy,
  mapImage: (p: ImageResolvedPart) => F,
): {
  readonly prompt: Array<
    | { role: "system"; content: string }
    | { role: "user"; content: Array<AiSdkTextPart | F> }
    | { role: "assistant"; content: Array<AiSdkTextPart | AiSdkToolCallPart> }
    | { role: "tool"; content: AiSdkToolResultPart[] }
  >;
  readonly degraded: readonly DegradedPart[];
} => {
  const relocated = relocateToolImages(input, policy, AI_SDK_IMAGE_RULES);
  const degraded: DegradedPart[] = [...relocated.degraded];
  const names = toolUseNames(relocated.messages);
  const route = (blocks: readonly ContentBlock[], role: LLMMessage["role"]): readonly ResolvedPart[] => {
    const r = resolveParts(blocks, role, policy, AI_SDK_IMAGE_RULES);
    degraded.push(...r.degraded);
    return r.parts;
  };
  const prompt: Array<
    | { role: "system"; content: string }
    | { role: "user"; content: Array<AiSdkTextPart | F> }
    | { role: "assistant"; content: Array<AiSdkTextPart | AiSdkToolCallPart> }
    | { role: "tool"; content: AiSdkToolResultPart[] }
  > = systemPrompt ? [{ role: "system", content: systemPrompt }] : [];
  const pushToolResult = (part: AiSdkToolResultPart): void => {
    const last = prompt[prompt.length - 1];
    if (last !== undefined && last.role === "tool") {
      prompt[prompt.length - 1] = { role: "tool", content: [...last.content, part] };
    } else {
      prompt.push({ role: "tool", content: [part] });
    }
  };
  const toolResult = (id: string, name: string | undefined, text: string): AiSdkToolResultPart => ({
    type: "tool-result",
    toolCallId: id,
    toolName: name ?? names.get(id) ?? "unknown",
    output: { type: "text", value: text },
  });

  for (const m of relocated.messages) {
    if (m.role === "system") {
      prompt.push({ role: "system", content: m.content });
    } else if (m.role === "tool") {
      const text = typeof m.content === "string" ? m.content : joinText(route(m.content, "tool"));
      pushToolResult(toolResult(m.toolCallId, m.toolName, text));
    } else if (m.role === "user") {
      if (typeof m.content === "string") {
        prompt.push({ role: "user", content: [{ type: "text", text: m.content }] });
        continue;
      }
      // Anthropic-style tool_result blocks inside a user message are tool results.
      for (const b of m.content) {
        if (b.type === "tool_result") pushToolResult(toolResult(b.tool_use_id, undefined, b.content));
      }
      const parts = userParts(route(m.content, "user"), mapImage).filter((p) => p.type !== "text" || p.text !== "");
      if (parts.length > 0) prompt.push({ role: "user", content: parts });
    } else if (typeof m.content === "string") {
      prompt.push({ role: "assistant", content: [{ type: "text", text: m.content }] });
    } else {
      const text = joinText(route(m.content, "assistant"));
      const calls = m.content.flatMap((b): AiSdkToolCallPart[] =>
        b.type === "tool_use"
          ? [{ type: "tool-call", toolCallId: b.id, toolName: b.name, input: parseToolInput(b.input) }]
          : [],
      );
      const content: Array<AiSdkTextPart | AiSdkToolCallPart> = [
        ...(text !== "" ? [{ type: "text" as const, text }] : []),
        ...calls,
      ];
      if (content.length > 0) prompt.push({ role: "assistant", content });
    }
  }
  return { prompt, degraded };
};

/**
 * Convert RA messages to an AI SDK prompt. Native tool calls map both ways:
 * assistant `tool_use` blocks become `tool-call` parts (input as an object) and
 * tool results become `tool-result` parts in `tool` messages, with the tool
 * name taken from the message, else from the assistant call with the same id.
 * Consecutive tool results merge into one `tool` message. Images route through
 * the shared content policy (degrading to a text stub when the model has no
 * image input), emitting raw `string | URL` for spec `"v3"` and tagged
 * `SharedV4FileData` for spec `"v4"`.
 *
 * @param input - provider-neutral messages
 * @param systemPrompt - request-level system prompt, placed first
 * @param policy - the per-request content policy
 * @param spec - target AI SDK specification version (`"v3"` or `"v4"`, default `"v4"`)
 * @returns the AI SDK prompt plus the degradations to emit
 */
export function toAiSdkPrompt(
  input: readonly LLMMessage[],
  systemPrompt: string | undefined,
  policy: ContentPolicy,
  spec: "v3",
): { readonly prompt: AiSdkPromptMessageV3[]; readonly degraded: readonly DegradedPart[] };
export function toAiSdkPrompt(
  input: readonly LLMMessage[],
  systemPrompt: string | undefined,
  policy: ContentPolicy,
  spec?: "v4",
): { readonly prompt: AiSdkPromptMessageV4[]; readonly degraded: readonly DegradedPart[] };
export function toAiSdkPrompt(
  input: readonly LLMMessage[],
  systemPrompt: string | undefined,
  policy: ContentPolicy,
  spec: "v3" | "v4" = "v4",
): { readonly prompt: AiSdkPromptMessageV3[] | AiSdkPromptMessageV4[]; readonly degraded: readonly DegradedPart[] } {
  return spec === "v3"
    ? buildAiSdkPrompt(input, systemPrompt, policy, toV3FilePart)
    : buildAiSdkPrompt(input, systemPrompt, policy, toV4FilePart);
}

/** A tool-call input as the AI SDK prompt wants it: a parsed value, never a JSON string. */
const parseToolInput = (input: unknown): unknown => {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return { raw: input };
  }
};

/**
 * Map RA tool definitions to AI SDK function tools. The schema passes through
 * the shared normalizer so every provider sees the same repaired JSON Schema.
 *
 * @param tools - RA tool definitions
 */
export const toAiSdkTools = (tools: readonly ToolDefinition[]): AiSdkFunctionTool[] =>
  tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    inputSchema: normalizeToolSchemaFor(t.name, t.inputSchema),
  }));
