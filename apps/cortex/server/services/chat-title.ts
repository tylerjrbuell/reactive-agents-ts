/** Session name a chat starts with; only a session still carrying it is eligible for auto-naming. */
export const DEFAULT_CHAT_NAME = "New Chat";

const MAX_TITLE = 60;

/** Instant, model-free title: the first line of the user's message, clipped at a word. */
export function fallbackChatTitle(userMessage: string): string {
  const line = userMessage.replace(/\s+/g, " ").trim();
  if (line.length === 0) return DEFAULT_CHAT_NAME;
  if (line.length <= MAX_TITLE) return line;
  const cut = line.slice(0, MAX_TITLE);
  const space = cut.lastIndexOf(" ");
  return `${(space > 20 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * A model asked for plain text sometimes answers with a JSON object (`{"title": "..."}`),
 * bare or inside a code fence. Returns the string `title` (or `name`, any case) of such an
 * object, `""` for any other object-shaped text (never store raw braces), or `undefined`
 * when the text is not object-shaped at all.
 */
function unwrapJsonTitle(raw: string): string | undefined {
  const body = raw.trim().replace(/^```[a-z]*\s*/i, "").replace(/\s*```$/, "").trim();
  if (!body.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      for (const key of ["title", "name"]) {
        for (const [k, v] of Object.entries(parsed)) {
          if (k.toLowerCase() === key && typeof v === "string") return v;
        }
      }
    }
  } catch {
    // not valid JSON: still object-shaped, so no title
  }
  return "";
}

/**
 * Normalise a model-written title: single line, no wrapping quotes / markdown / trailing period.
 * A JSON object answer is unwrapped to its title; JSON with no title yields `""` so the
 * provisional title stays.
 */
export function cleanChatTitle(raw: string): string {
  const json = unwrapJsonTitle(raw);
  if (json !== undefined) return json === "" ? "" : cleanChatTitle(json);
  const first = raw.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  const stripped = first
    .replace(/^(title\s*:\s*)/i, "")
    .replace(/^["'`*_#\s]+|["'`*_\s]+$/g, "")
    .replace(/\.$/, "")
    .trim();
  return stripped.length > MAX_TITLE ? fallbackChatTitle(stripped) : stripped;
}
