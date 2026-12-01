/**
 * Defence in depth for global secrets (`{{secret.NAME}}`).
 *
 * A secret is substituted in memory at build time (`resolveSecretTokens`), and the only place that
 * happens registers the value here ({@link registerRevealedSecrets}). Ingest then passes every event
 * through {@link scrubSecrets} before it is stored or broadcast, so a secret that an MCP server echoes
 * back in a tool result or error cannot land in the event log or the live stream.
 *
 * Values shorter than {@link MIN_SCRUB_LENGTH} are not scrubbed: replacing a 2-character string would
 * mangle unrelated text, and such a value is not a credential. The registry is in-memory (a secret is
 * revealed again, and re-registered, every time an agent that uses it is built).
 */

/** Shortest value worth scrubbing. */
export const MIN_SCRUB_LENGTH = 6;
/** What replaces a scrubbed value. */
export const SCRUBBED = "[secret]";

const revealed = new Set<string>();

/** Remember values the build just substituted so events carrying them are scrubbed. */
export function registerRevealedSecrets(values: readonly string[]): void {
  for (const v of values) if (v.length >= MIN_SCRUB_LENGTH) revealed.add(v);
}

/** Forget every registered value (tests). */
export function clearRevealedSecrets(): void {
  revealed.clear();
}

const scrubString = (s: string): string => {
  let out = s;
  // Longest first so a secret that contains another is replaced whole.
  for (const v of [...revealed].sort((a, b) => b.length - a.length)) {
    if (out.includes(v)) out = out.split(v).join(SCRUBBED);
  }
  return out;
};

/**
 * `value` with every registered secret replaced by {@link SCRUBBED}, in every string leaf and object
 * key. Returns `value` itself (no copy) when no secret is registered.
 */
export function scrubSecrets<T>(value: T): T {
  if (revealed.size === 0) return value;
  const visit = (node: unknown): unknown => {
    if (typeof node === "string") return scrubString(node);
    if (Array.isArray(node)) return node.map(visit);
    // Plain objects only: a Date, Map or class instance keeps its own serialisation.
    if (node !== null && typeof node === "object" && (Object.getPrototypeOf(node) === Object.prototype || Object.getPrototypeOf(node) === null)) {
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [scrubString(k), visit(v)]));
    }
    return node;
  };
  return visit(value) as T;
}
