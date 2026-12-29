/**
 * G7 byte-prefix checker: the outgoing request of one iteration (or chat turn)
 * must be an exact byte prefix of the next one, apart from the request-only
 * tail the harness appends last. A provider that caches by prefix (Anthropic
 * breakpoints, Ollama/llama.cpp KV cache) re-prefills everything after the
 * first changed byte.
 *
 * Compared: `tools`, `systemPrompt`, and the persisted messages, which are the
 * request minus its trailing request-only tail. The tail is the last message
 * when it is a `user` turn opening with the harness-status label or the
 * prefetch marker (`volatile-tail.ts`). A tail merged INTO an earlier message
 * is not stripped, so it shows up as a changed persisted message.
 *
 * Pure and dependency-light so runtime tests can import it or re-implement it.
 */
import type { ProviderRequest } from "../../src/assembly/types.js";
import { isRequestTailText } from "../../src/kernel/state/guidance-channel.js";

/** The prefetch marker `volatile-tail.ts` puts ahead of the label (restateTask). */
const PREFETCH_MARKER = "[Prefetched inputs above";

type WireMessage = ProviderRequest["messages"][number];

const textOf = (m: WireMessage): string =>
  typeof m.content === "string" ? m.content : JSON.stringify(m.content);

/** True when `m` is the harness's request-only tail message. */
export const isRequestTail = (m: WireMessage): boolean =>
  m.role === "user" && (isRequestTailText(textOf(m)) || textOf(m).startsWith(PREFETCH_MARKER));

/** The persisted thread: the request without its trailing request-only tail. */
export const persistedMessages = (request: ProviderRequest): readonly WireMessage[] => {
  const last = request.messages.at(-1);
  return last !== undefined && isRequestTail(last) ? request.messages.slice(0, -1) : request.messages;
};

export interface PrefixCheckOptions {
  /**
   * A compaction or config-change boundary between the two requests: the
   * persisted thread may legitimately be rewritten. `tools` and `system` are
   * still compared.
   */
  readonly boundary?: boolean;
}

/** Why `next` is not a byte-stable continuation of `prev`. Empty when it is. */
export const checkByteStablePrefix = (
  prev: ProviderRequest,
  next: ProviderRequest,
  options: PrefixCheckOptions = {},
): readonly string[] => {
  const violations: string[] = [];
  if (JSON.stringify(prev.tools) !== JSON.stringify(next.tools)) violations.push("tools changed");
  if (prev.systemPrompt !== next.systemPrompt) violations.push("system prompt changed");
  if (options.boundary !== true) {
    const a = persistedMessages(prev);
    const b = persistedMessages(next);
    if (b.length < a.length) violations.push(`persisted thread shrank: ${a.length} -> ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) {
        violations.push(`persisted message ${i} changed`);
        break;
      }
    }
  }
  return violations;
};

/** Throws (a failed `expect`-style assertion) when `next` breaks the byte prefix of `prev`. */
export const assertByteStablePrefix = (
  prev: ProviderRequest,
  next: ProviderRequest,
  options: PrefixCheckOptions = {},
): void => {
  const violations = checkByteStablePrefix(prev, next, options);
  if (violations.length > 0) {
    throw new Error(`G7 byte prefix broken: ${violations.join("; ")}`);
  }
};
