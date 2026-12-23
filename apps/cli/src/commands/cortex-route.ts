/**
 * Opportunistic Cortex routing for `rax reflex` and `rax bot`.
 *
 * When a Cortex server is reachable and a token is available, a command is
 * executed through Cortex `/api/ops/<opId>` so the CLI and Cortex share one
 * runtime store. Otherwise the caller falls back to the local file/RunStore path.
 * `--local` skips Cortex entirely with zero network calls.
 */
import { homedir } from "node:os";
import { resolveCortexToken, resolveCortexUrl, type CortexOpsIo } from "./cortex-ops.js";

/** Route flags stripped from argv before it reaches a local command. */
export interface SplitRouteFlags {
  readonly local: boolean;
  readonly url?: string;
  readonly rest: string[];
}

/** Strip `--local` and `--url <u>` / `--url=<u>`; every other token is kept in order. */
export function splitRouteFlags(args: readonly string[]): SplitRouteFlags {
  let local = false;
  let url: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--local") {
      local = true;
    } else if (token === "--url") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        url = next;
        i += 1;
      }
    } else if (token.startsWith("--url=")) {
      url = token.slice("--url=".length);
    } else {
      rest.push(token);
    }
  }
  return { local, url, rest };
}

const PROBE_TIMEOUT_MS = 300;
const EXEC_TIMEOUT_MS = 10_000;

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.trim() };
  }
}

function errorText(body: unknown, fallback: string): string {
  if (body !== null && typeof body === "object") {
    const rec = body as Record<string, unknown>;
    if (typeof rec.message === "string") return rec.message;
    if (typeof rec.error === "string") return rec.error;
  }
  return fallback;
}

/**
 * Try to run `opId` on Cortex. Returns the process exit code, or `undefined`
 * when the caller should fall back to the local path (`--local`, no token,
 * Cortex unreachable, or catalog probe not 2xx).
 */
export async function tryCortexOp(
  opId: string,
  payload: Record<string, unknown>,
  args: readonly string[],
  io: CortexOpsIo = {},
): Promise<number | undefined> {
  const { local, url } = splitRouteFlags(args);
  if (local) return undefined;

  const env = io.env ?? process.env;
  const token = resolveCortexToken(env, io.homeDir ?? homedir());
  if (token === undefined) return undefined;

  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));
  const fetchFn = io.fetchFn ?? fetch;
  const baseUrl = resolveCortexUrl(url, env);
  const auth = { authorization: `Bearer ${token}` };

  try {
    const probe = await fetchFn(`${baseUrl}/api/ops`, {
      method: "GET",
      headers: auth,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!probe.ok) return undefined;
  } catch {
    return undefined;
  }

  let res: Response;
  try {
    res = await fetchFn(`${baseUrl}/api/ops/${encodeURIComponent(opId)}`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(EXEC_TIMEOUT_MS),
    });
  } catch (err) {
    stderr(`Network error calling ${opId}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const body = await readBody(res);
  if (res.status === 200) {
    stdout(JSON.stringify(body, null, 2));
    const failed = body !== null && typeof body === "object" && (body as Record<string, unknown>).ok === false;
    return failed ? 1 : 0;
  }
  if (res.status === 400) {
    stderr(`Invalid input for "${opId}": ${errorText(body, "bad request")}`);
    return 2;
  }
  if (res.status === 401 || res.status === 403) {
    stderr(`Access refused (${res.status}) on "${opId}": ${errorText(body, "permission denied")}`);
    return 3;
  }
  stderr(`Cortex error (${res.status}) on "${opId}": ${errorText(body, res.statusText)}`);
  return 1;
}
