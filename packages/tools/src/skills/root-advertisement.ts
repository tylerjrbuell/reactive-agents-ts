/**
 * Root advertisement: the workspace file tools' model-facing text names the
 * additional roots a developer granted (`.withTools({ additionalRoots })`),
 * with their access, so the model can find and use them.
 *
 * Without this, every path parameter said "absolute paths outside the working
 * root are refused" even when config allowed another directory, and the model
 * told the user a write there was impossible without ever trying it.
 *
 * This only ADVERTISES what ./path-policy.ts already allows; it never widens
 * access. The roots come from the active run (`getAdditionalRoots()`: the run
 * slot, then the ALS store), read when the registry hands a definition out, so
 * each agent's runs see their own roots. With no additional roots a definition
 * is returned unchanged (same object), so default descriptions stay byte-equal.
 */
import type { ToolDefinition, ToolParameter } from "../types.js";
import { getFileRoot } from "./file-root.js";
import { allowedRoots, describeRoots, type AllowedRoot } from "./path-policy.js";

/**
 * The active run's additional roots, the primary (file) root excluded. Read on
 * the calling fiber: call it inside the run (see ./path-policy.ts carriers).
 */
export function activeAdditionalRoots(): ReadonlyArray<AllowedRoot> {
  return allowedRoots(getFileRoot()).slice(1);
}

/**
 * The single-root sentence of the file tools' path rule (file-operations.ts
 * `PATH_RULE`). Exported so the rule and its with-roots rewrite cannot drift.
 */
export const ROOT_ONLY_ABSOLUTE_RULE =
  "An absolute path is accepted only if it is inside the working root; absolute paths outside it are refused. ";

/**
 * Built-in tools whose parameters take a workspace path, by tool name, with
 * the parameter names. Only `source: "builtin"` definitions are rewritten, so a
 * tool another source registers under one of these names is left alone.
 */
export const WORKSPACE_PATH_PARAMETERS: Readonly<Record<string, readonly string[]>> = {
  "file-read": ["path"],
  "file-write": ["path"],
  "file-edit": ["path"],
  "list-directory": ["path"],
  grep: ["path"],
};

/** The with-roots replacement for {@link ROOT_ONLY_ABSOLUTE_RULE}. */
export function absoluteRuleWithRoots(roots: ReadonlyArray<AllowedRoot>): string {
  return (
    "An absolute path is accepted only if it is inside the working root or an additional root; absolute paths outside them are refused. " +
    `Additional roots (use an absolute path): ${describeRoots(roots)}. `
  );
}

/** A path parameter's description with the additional roots named. */
function advertiseParameter(parameter: ToolParameter, roots: ReadonlyArray<AllowedRoot>): ToolParameter {
  const text = parameter.description;
  const description = text.includes(ROOT_ONLY_ABSOLUTE_RULE)
    ? text.replace(ROOT_ONLY_ABSOLUTE_RULE, absoluteRuleWithRoots(roots))
    : `${text}${text.endsWith(" ") ? "" : " "}Also reachable by absolute path: ${describeRoots(roots)}.`;
  return { ...parameter, description };
}

/** What list-directory adds to its result when additional roots are granted. */
const LIST_DIRECTORY_ROOTS_NOTE =
  " The result also carries additionalRoots: [{ path, access }], the other directories you may use.";

/**
 * `definition` with its workspace path parameters naming `roots` (the
 * additional roots, primary root excluded). Returned unchanged (same object)
 * when `roots` is empty or the tool takes no workspace path.
 */
export function advertiseAdditionalRoots(
  definition: ToolDefinition,
  roots: ReadonlyArray<AllowedRoot>,
): ToolDefinition {
  if (roots.length === 0 || definition.source !== "builtin") return definition;
  const pathParams = WORKSPACE_PATH_PARAMETERS[definition.name];
  if (pathParams === undefined) return definition;
  return {
    ...definition,
    // Only list-directory changes its own description: its result shape grows.
    ...(definition.name === "list-directory" ? { description: definition.description + LIST_DIRECTORY_ROOTS_NOTE } : {}),
    parameters: definition.parameters.map((p) => (pathParams.includes(p.name) ? advertiseParameter(p, roots) : p)),
  };
}
