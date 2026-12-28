/**
 * Dynamic path resolution helpers for Reactive Agents state directories.
 *
 * Browser-safe: avoids static `node:*` imports so `@reactive-agents/core` can
 * be bundled by browser UIs (e.g. Cortex UI) while resolving `node:os` and
 * `node:path` dynamically via `process.getBuiltinModule` on Bun and Node 22.5+.
 *
 * @module
 */

type NodeOsLike = {
  readonly homedir: () => string;
};

type NodePathLike = {
  readonly join: (...paths: readonly string[]) => string;
};

type ProcessLike = {
  readonly env?: NodeJS.ProcessEnv;
  readonly getBuiltinModule?: (id: string) => unknown;
};

const getProcess = (): ProcessLike | undefined =>
  (globalThis as { readonly process?: ProcessLike }).process;

const getBuiltin = <T>(id: string): T | undefined => {
  const proc = getProcess();
  if (typeof proc?.getBuiltinModule !== "function") return undefined;
  try {
    return proc.getBuiltinModule(id) as T | undefined;
  } catch {
    return undefined;
  }
};

const joinHomePath = (baseHome: string, leaf: string): string => {
  const pathMod = getBuiltin<NodePathLike>("node:path");
  if (pathMod) {
    return pathMod.join(baseHome, leaf);
  }
  const normalizedBase = baseHome.replace(/[\\/]+$/, "");
  return normalizedBase.length > 0 ? `${normalizedBase}/${leaf}` : leaf;
};

const nonEmptyTrimmed = (value: string | undefined): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/**
 * Resolve the Reactive Agents home directory dynamically at call time.
 *
 * Resolution order:
 * 1. `env.REACTIVE_AGENTS_HOME` (trimmed, when non-empty)
 * 2. `join(env.HOME, ".reactive-agents")` (trimmed, when non-empty)
 * 3. `join(env.USERPROFILE, ".reactive-agents")` (trimmed, when non-empty)
 * 4. `join(os.homedir(), ".reactive-agents")`
 *
 * Never caches `process.env` or `os.homedir()` at module load time so tests
 * and isolated runs can redirect state by setting `REACTIVE_AGENTS_HOME` or
 * `HOME` at runtime.
 *
 * @param env - Environment map to inspect. Defaults to `process.env` at call time.
 * @returns Resolved path to the Reactive Agents home directory.
 */
export function resolveReactiveAgentsHome(env?: NodeJS.ProcessEnv): string {
  const sourceEnv: NodeJS.ProcessEnv = env ?? getProcess()?.env ?? {};

  const explicit = nonEmptyTrimmed(sourceEnv.REACTIVE_AGENTS_HOME);
  if (explicit !== undefined) {
    return explicit;
  }

  const baseHome =
    nonEmptyTrimmed(sourceEnv.HOME) ??
    nonEmptyTrimmed(sourceEnv.USERPROFILE) ??
    getBuiltin<NodeOsLike>("node:os")?.homedir() ??
    "";

  return joinHomePath(baseHome, ".reactive-agents");
}
