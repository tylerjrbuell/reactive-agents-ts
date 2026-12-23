/**
 * Which host programs a validated shell-execute command runs, and what the
 * child process gets because of them: the PATH directories they live in, and
 * (allowlistMode "classifier" only) the gh / gws credential environment.
 *
 * Strict mode never calls the per-command helpers: its PATH and grants come
 * only from the developer's `additionalCommands` / `commandAccess`.
 * Leaf module: imports only other leaf shell modules.
 */
import { spawnSync } from "node:child_process";
import { parseHeredoc } from "./shell-heredoc.js";
import { shellWords, splitCommandSegments } from "./shell-command-segments.js";

/** CLIs whose stored login the host shell forwards (see `buildHostShellEnv`). */
const CREDENTIAL_CLIS: ReadonlySet<string> = new Set(["gh", "gws"]);

/**
 * Resolve host PATH directories for explicitly opted-in commands.
 *
 * This keeps the default shell PATH strict while allowing developers to opt
 * in specific CLIs that are installed in user-local global bin directories
 * (for example, ~/.bun/bin or npm global bin paths).
 */
export function resolveCommandDirectories(commands: ReadonlyArray<string>): ReadonlyArray<string> {
  const hostPath = process.env.PATH;
  if (!hostPath || commands.length === 0) return [];

  const safeCommandName = /^[A-Za-z0-9._-]+$/;
  const dirs = new Set<string>();

  for (const commandName of commands) {
    if (!safeCommandName.test(commandName)) continue;
    const lookup = spawnSync("sh", ["-c", "command -v \"$1\"", "sh", commandName], {
      encoding: "utf8",
      env: { PATH: hostPath },
    });

    if (lookup.status !== 0) continue;
    const binaryPath = lookup.stdout.trim().split("\n")[0]?.trim();
    if (!binaryPath || !binaryPath.startsWith("/")) continue;

    const lastSlash = binaryPath.lastIndexOf("/");
    if (lastSlash <= 0) continue;
    dirs.add(binaryPath.slice(0, lastSlash));
  }

  return [...dirs];
}

/**
 * Program basenames a command runs: the first word of each pipeline segment,
 * after leading `NAME=value` assignments. Tokenised (quotes, `;`, `&&`, `|`),
 * never a substring match, so `echo gh` and `ghost` do not count as `gh`.
 * A heredoc body is data and is not read.
 */
export function invokedPrograms(command: string): string[] {
  const line = parseHeredoc(command)?.head ?? command;
  const names = new Set<string>();
  for (const segment of splitCommandSegments(line.trim())) {
    const word = shellWords(segment).find((w) => !/^[A-Za-z_]\w*=/.test(w));
    if (word !== undefined) names.add(word.includes("/") ? word.split("/").pop()! : word);
  }
  return [...names].filter((name) => name !== "");
}

/**
 * The commands a run is granted for credential forwarding: `allowed` plus, in
 * classifier mode only, `gh` / `gws` when the command actually runs them. Strict
 * mode returns `allowed` unchanged.
 */
export function grantedForRun(
  command: string,
  allowed: ReadonlyArray<string>,
  mode: "strict" | "classifier" | undefined,
): ReadonlyArray<string> {
  if (mode !== "classifier") return allowed;
  const extra = invokedPrograms(command).filter((name) => CREDENTIAL_CLIS.has(name) && !allowed.includes(name));
  return extra.length === 0 ? allowed : [...allowed, ...extra];
}

/**
 * `PATH` for a run: `basePath` plus, in classifier mode only, the host PATH
 * directory of each program the command runs (`bun`, `uv`, `cargo`, ...) that
 * the base directories do not already provide. HOME is untouched.
 */
export function pathForRun(
  command: string,
  basePath: string,
  mode: "strict" | "classifier" | undefined,
): string {
  if (mode !== "classifier") return basePath;
  const have = new Set(basePath.split(":"));
  const extra = resolveCommandDirectories(invokedPrograms(command)).filter((dir) => !have.has(dir));
  return extra.length === 0 ? basePath : [...basePath.split(":"), ...extra].join(":");
}
