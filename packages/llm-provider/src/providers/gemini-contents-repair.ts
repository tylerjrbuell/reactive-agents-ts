import type { GeminiContent, GeminiPart } from "./gemini-messages.js";

/**
 * Deterministic repair of Gemini `contents` so a history built on another
 * provider (a chat session that switched provider mid-session, a tool turn
 * whose results were dropped, empty assistant turns) never reaches Gemini in a
 * shape it answers with `400 INVALID_ARGUMENT`.
 *
 * Gemini's rules, enforced here:
 *  - no empty or whitespace-only text part, no content without parts
 *  - a model content's `functionCall` parts are answered by `functionResponse`
 *    parts in the very next user content, one per call (parallel results merge)
 *
 * Not enforced (Gemini accepts them, and no live 400 was shown): strict role
 * alternation and a leading model content.
 *
 * A call or response that cannot be paired is demoted to a text part: the
 * information stays in the prompt, the wire shape stays valid. No model call.
 */

type CallPart = Extract<GeminiPart, { functionCall: unknown }>;
type ResponsePart = Extract<GeminiPart, { functionResponse: unknown }>;

const isCall = (p: GeminiPart): p is CallPart => "functionCall" in p;
const isResponse = (p: GeminiPart): p is ResponsePart => "functionResponse" in p;

const asJson = (v: unknown): string => {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
};

const callAsText = (p: CallPart): GeminiPart => ({
  text: `[called tool ${p.functionCall.name} with ${asJson(p.functionCall.args)}]`,
});
const responseAsText = (p: ResponsePart): GeminiPart => ({
  text: `[result of tool ${p.functionResponse.name}: ${asJson(p.functionResponse.response)}]`,
});

const dropEmpty = (contents: readonly GeminiContent[]): GeminiContent[] =>
  contents
    .map((c) => ({
      role: c.role,
      parts: c.parts.filter((p) => !("text" in p) || p.text.trim().length > 0),
    }))
    .filter((c) => c.parts.length > 0);

const onlyResponses = (c: GeminiContent): boolean => c.role === "user" && c.parts.every(isResponse);

/**
 * Parallel tool results arrive as one tool message each. Gemini wants all
 * responses of a step in ONE user content (count must equal the calls), so
 * adjacent response-only user contents merge. Other adjacent same-role
 * contents are left alone: Gemini accepts those.
 */
const mergeAdjacentResponses = (contents: readonly GeminiContent[]): GeminiContent[] => {
  const out: GeminiContent[] = [];
  for (const c of contents) {
    const last = out[out.length - 1];
    if (last !== undefined && onlyResponses(last) && onlyResponses(c)) last.parts = [...last.parts, ...c.parts];
    else out.push({ role: c.role, parts: [...c.parts] });
  }
  return out;
};

/** Pair each model content's calls with the responses of the next user content; demote the rest. */
const pairCallsAndResponses = (contents: GeminiContent[]): GeminiContent[] => {
  const out = contents.map((c) => ({ role: c.role, parts: [...c.parts] }));
  for (let i = 0; i < out.length; i++) {
    const cur = out[i]!;
    const next = out[i + 1];
    if (cur.role === "model") {
      const calls = cur.parts.filter(isCall);
      if (calls.length === 0) continue;
      const responses = next !== undefined && next.role === "user" ? next.parts.filter(isResponse) : [];
      const unusedResponses = [...responses];
      const unmatchedCalls: CallPart[] = [];
      for (const call of calls) {
        const k = unusedResponses.findIndex((r) => r.functionResponse.name === call.functionCall.name);
        if (k >= 0) unusedResponses.splice(k, 1);
        else unmatchedCalls.push(call);
      }
      // Leftovers pair by position: the response name may be a placeholder.
      const pairedByPosition = Math.min(unmatchedCalls.length, unusedResponses.length);
      for (let k = 0; k < pairedByPosition; k++) {
        unusedResponses[k]!.functionResponse.name = unmatchedCalls[k]!.functionCall.name;
      }
      const demotedCalls = new Set<GeminiPart>(unmatchedCalls.slice(pairedByPosition));
      const demotedResponses = new Set<GeminiPart>(unusedResponses.slice(pairedByPosition));
      cur.parts = cur.parts.map((p) => (demotedCalls.has(p) ? callAsText(p as CallPart) : p));
      if (next !== undefined && next.role === "user") {
        next.parts = next.parts.map((p) => (demotedResponses.has(p) ? responseAsText(p as ResponsePart) : p));
      }
    } else {
      // A user content's responses were already handled by the model content
      // before it; any left here follow no model content with calls.
      const prev = out[i - 1];
      if (prev === undefined || prev.role !== "model" || !prev.parts.some(isCall)) {
        cur.parts = cur.parts.map((p) => (isResponse(p) ? responseAsText(p) : p));
      }
    }
  }
  return out;
};

/**
 * Repair `contents` into a shape Gemini accepts. Pure; returns new contents.
 *
 * @param contents — converted contents (see `toGeminiContents`)
 */
export const repairGeminiContents = (contents: readonly GeminiContent[]): GeminiContent[] => {
  return dropEmpty(pairCallsAndResponses(mergeAdjacentResponses(dropEmpty(contents))));
};

const MAX_SHAPE_ENTRIES = 60;

/**
 * One-line summary of a request's shape for a 400 error: role sequence
 * (`U` user text, `M` model text, `C` model with function calls, `F` user with
 * function responses), tool declaration count, model, thinking on/off. Never
 * carries prompt text, tool arguments or keys.
 *
 * @param model — model id
 * @param contents — the contents actually sent
 * @param cfg — the generation config actually sent
 */
export const summarizeGeminiRequestShape = (
  model: string,
  contents: readonly GeminiContent[],
  cfg: Record<string, unknown>,
): string => {
  const symbols = contents.map((c) =>
    c.parts.some(isResponse) ? "F" : c.parts.some(isCall) ? "C" : c.role === "user" ? "U" : "M",
  );
  const shown = symbols.slice(0, MAX_SHAPE_ENTRIES).join(",");
  const seq = symbols.length > MAX_SHAPE_ENTRIES ? `${shown},+${symbols.length - MAX_SHAPE_ENTRIES}` : shown;
  const toolDecls = (cfg.tools as ReadonlyArray<{ functionDeclarations?: readonly unknown[] }> | undefined)?.reduce(
    (n, t) => n + (t.functionDeclarations?.length ?? 0),
    0,
  );
  const thinking = cfg.thinkingConfig !== undefined ? "on" : "off";
  return `model=${model} contents=${contents.length} roles=${seq || "-"} tools=${toolDecls ?? 0} thinking=${thinking} systemInstruction=${cfg.systemInstruction !== undefined ? "yes" : "no"}`;
};
