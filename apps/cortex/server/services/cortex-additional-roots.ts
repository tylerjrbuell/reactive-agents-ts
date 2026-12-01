/**
 * Extra directories an agent may use besides its workspace: the Lab's "Extra directories" list,
 * one-to-one with the framework's `.withTools({ additionalRoots })` / `AgentConfig.tools.additionalRoots`.
 *
 * Cortex stores each path as the person typed it (`~/Downloads` stays `~/Downloads`): the framework
 * expands `~`, makes the path absolute and rejects a malformed entry with `ToolsOptionError` when the
 * agent is built, so Cortex re-implements none of that. Access defaults to `"read"` in the framework;
 * an omitted `access` stays omitted here. Wider access is an explicit per-agent opt-in: nothing is
 * granted unless the list names it.
 */
import type { AdditionalRootInput } from "@reactive-agents/runtime";

/** One extra directory: a path and its access (`"read"` when omitted). */
export type CortexAdditionalRoot = AdditionalRootInput;

/**
 * Parse a stored or posted `additionalRoots` value. Entries without a non-empty string `path` are
 * dropped, a repeated path keeps its first entry (the framework's rule), and an `access` that is not
 * `"read"` or `"read-write"` is left out so it reads as the safe default. `undefined` when none remain.
 */
export function parseCortexAdditionalRoots(raw: unknown): CortexAdditionalRoot[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: CortexAdditionalRoot[] = [];
  for (const entry of raw as readonly unknown[]) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { path, access } = entry as { path?: unknown; access?: unknown };
    if (typeof path !== "string") continue;
    const p = path.trim();
    if (p === "" || seen.has(p)) continue;
    seen.add(p);
    out.push({ path: p, ...(access === "read" || access === "read-write" ? { access } : {}) });
  }
  return out.length > 0 ? out : undefined;
}
