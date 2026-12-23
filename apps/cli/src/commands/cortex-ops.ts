/**
 * Generic schema-driven HTTP client for `rax cortex <noun> [verb] [flags...]`.
 *
 * Talks to Cortex's `/api/ops` (catalog) and `/api/ops/:id` (execution) endpoints
 * with deterministic Item 267 CLI healing, token precedence, and strict exit codes.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CORTEX_OP_NOUNS,
  detectPlaceholder,
  formatHealError,
  isOpsInvocation,
  resolveNoun,
  suggestVerb,
} from "./cortex-ops-heal.js";
import {
  assembleOpPayload,
  renderNounHelp,
  renderOpHelp,
  type CortexOpCatalogItem,
  type ParsedFlag,
} from "./cortex-ops-schema.js";

export { isOpsInvocation };

const DEFAULT_CORTEX_URL = "http://127.0.0.1:4321";

/** Injectable I/O and environment hooks for deterministic testing. */
export interface CortexOpsIo {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly readStdin?: () => Promise<string>;
  readonly fetchFn?: typeof fetch;
}

interface RawParsedArgs {
  readonly urlFlag?: string;
  readonly json: boolean;
  readonly offer: boolean;
  readonly showHelp: boolean;
  readonly inputSource?: string;
  readonly positionals: readonly string[];
  readonly flags: readonly ParsedFlag[];
  readonly flagError?: string;
}

/** Resolve Cortex base URL: `--url` flag -> `CORTEX_URL` env -> `http://127.0.0.1:4321`. */
export function resolveCortexUrl(
  urlFlag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = urlFlag?.trim() || env.CORTEX_URL?.trim() || DEFAULT_CORTEX_URL;
  return raw.replace(/\/+$/, "");
}

/**
 * Resolve Cortex Bearer token with strict precedence:
 * `CORTEX_RUN_TOKEN` -> `CORTEX_TOKEN` -> `<CORTEX_DATA_DIR || ~/.reactive-agents/cortex>/token`.
 */
export function resolveCortexToken(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string | undefined {
  const runToken = env.CORTEX_RUN_TOKEN?.trim();
  if (runToken) return runToken;

  const envToken = env.CORTEX_TOKEN?.trim();
  if (envToken) return envToken;

  const dataDir =
    env.CORTEX_DATA_DIR?.trim() ||
    env.REACTIVE_AGENTS_CORTEX_DIR?.trim() ||
    join(homeDir, ".reactive-agents", "cortex");
  const tokenPath = join(dataDir, "token");
  if (!existsSync(tokenPath)) return undefined;
  try {
    const fileToken = readFileSync(tokenPath, "utf8").trim();
    return fileToken.length > 0 ? fileToken : undefined;
  } catch {
    return undefined;
  }
}

function parseRawArgs(argv: readonly string[]): RawParsedArgs {
  let urlFlag: string | undefined;
  let json = false;
  let offer = false;
  let showHelp = false;
  let inputSource: string | undefined;
  const positionals: string[] = [];
  const flags: ParsedFlag[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--json") {
      json = true;
    } else if (token === "--offer") {
      offer = true;
    } else if (token === "-h" || token === "--help") {
      showHelp = true;
    } else if (token === "--url") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return { json, offer, showHelp, positionals, flags, flagError: "--url requires a value." };
      }
      urlFlag = next;
      i += 1;
    } else if (token.startsWith("--url=")) {
      urlFlag = token.slice("--url=".length);
    } else if (token === "--input") {
      const next = argv[i + 1];
      if (next === undefined) {
        return { json, offer, showHelp, positionals, flags, flagError: "--input requires @path or -." };
      }
      inputSource = next;
      i += 1;
    } else if (token.startsWith("--input=")) {
      inputSource = token.slice("--input=".length);
    } else if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flags.push({ rawName: token.slice(2, eqIdx), value: token.slice(eqIdx + 1), inlineEquals: true });
      } else {
        const rawName = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--") && next !== "-h") {
          flags.push({ rawName, value: next, inlineEquals: false });
          i += 1;
        } else {
          flags.push({ rawName, value: true, inlineEquals: false });
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return { urlFlag, json, offer, showHelp, inputSource, positionals, flags };
}

function defaultReadStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

async function safeJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.trim() };
  }
}

function extractErrorFields(body: unknown): { readonly error?: string; readonly message?: string } {
  if (body !== null && typeof body === "object") {
    const rec = body as Record<string, unknown>;
    return {
      error: typeof rec.error === "string" ? rec.error : undefined,
      message: typeof rec.message === "string" ? rec.message : undefined,
    };
  }
  return {};
}

function buildHeaders(token: string | undefined, withJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (withJsonBody) headers["content-type"] = "application/json";
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return headers;
}

/**
 * Probe `POST /api/ops/<opId>` with an empty body for an op absent from the filtered catalog.
 * Returns the refusal status and code on 401/403; `undefined` on any other outcome.
 */
async function probeHiddenOp(
  fetchFn: typeof fetch,
  baseUrl: string,
  opId: string,
  token: string | undefined,
): Promise<{ readonly status: number; readonly code: string } | undefined> {
  try {
    const res = await fetchFn(`${baseUrl}/api/ops/${encodeURIComponent(opId)}`, {
      method: "POST",
      headers: buildHeaders(token, true),
      body: "{}",
    });
    if (res.status !== 401 && res.status !== 403) return undefined;
    const fields = extractErrorFields(await safeJson(res));
    return { status: res.status, code: fields.error ?? (res.status === 401 ? "unauthorized" : "forbidden") };
  } catch {
    return undefined;
  }
}

/**
 * Execute a `rax cortex <noun> [verb] [flags...]` command against `/api/ops`.
 * Returns the process exit code (`0`, `1`, `2`, or `3`).
 */
export async function runCortexOps(
  argv: readonly string[],
  io: CortexOpsIo = {},
): Promise<number> {
  const env = io.env ?? process.env;
  const homeDir = io.homeDir ?? homedir();
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));
  const fetchFn = io.fetchFn ?? fetch;
  const readStdin = io.readStdin ?? defaultReadStdin;

  // 1. Pre-dispatch <placeholder> guard (BEFORE any HTTP call)
  const placeholder = detectPlaceholder(argv);
  if (placeholder !== undefined) {
    const firstNonFlag = argv.find((t) => !t.startsWith("-"));
    const nounCheck = firstNonFlag ? resolveNoun(firstNonFlag) : { ok: false as const, reason: "unknown" as const };
    const targetNoun = nounCheck.ok ? nounCheck.noun : nounCheck.suggestion ?? "runs";
    const listCmd = targetNoun === "status" ? "rax cortex status --json" : `rax cortex ${targetNoun} list --json`;
    stderr(
      formatHealError(
        `Unfilled placeholder "${placeholder}" detected — replace template placeholders with real values.`,
        `List available ${targetNoun} first to get a real identifier.`,
        listCmd,
      ),
    );
    return 2;
  }

  // 2. Parse client flags & positionals
  const parsed = parseRawArgs(argv);
  if (parsed.flagError !== undefined) {
    stderr(formatHealError(parsed.flagError, undefined, "rax cortex --help"));
    return 2;
  }

  const [nounArg, verbArg, ...extraPositionals] = parsed.positionals;
  if (nounArg === undefined) {
    stderr(formatHealError("Missing Cortex noun.", `Valid nouns: ${CORTEX_OP_NOUNS.join(", ")}`, "rax cortex status --json"));
    return 2;
  }

  // 3. Noun validation & Item 267 synonym/Levenshtein healing
  const nounResult = resolveNoun(nounArg);
  if (!nounResult.ok) {
    const nounIdx = argv.indexOf(nounArg);
    const tail = nounIdx >= 0 && nounIdx + 1 < argv.length ? ` ${argv.slice(nounIdx + 1).join(" ")}` : "";
    if (nounResult.suggestion !== undefined) {
      stderr(formatHealError(`Unknown Cortex noun "${nounArg}". Did you mean "${nounResult.suggestion}"?`, undefined, `rax cortex ${nounResult.suggestion}${tail}`));
      return 2;
    }
    stderr(formatHealError(`Unknown Cortex noun "${nounArg}".`, `Valid nouns: ${CORTEX_OP_NOUNS.join(", ")}`, "rax cortex status --json"));
    return 2;
  }
  const noun = nounResult.noun;

  // 4. Fetch live op catalog from GET /api/ops
  const baseUrl = resolveCortexUrl(parsed.urlFlag, env);
  const token = resolveCortexToken(env, homeDir);

  let catalogRes: Response;
  const catalogPath = parsed.offer ? "/api/ops?offer=true" : "/api/ops";
  try {
    catalogRes = await fetchFn(`${baseUrl}${catalogPath}`, { method: "GET", headers: buildHeaders(token) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr(formatHealError(`Could not reach Cortex at ${baseUrl}: ${msg}`, "Start Cortex with 'rax cortex' or pass --url <url>.", "rax cortex --no-open"));
    return 1;
  }

  if (catalogRes.status === 401 || catalogRes.status === 403) {
    const errBody = extractErrorFields(await safeJson(catalogRes));
    stderr(formatHealError(`Authentication refused (${catalogRes.status}): ${errBody.message ?? errBody.error ?? "unauthorized"}`, "Set CORTEX_RUN_TOKEN, CORTEX_TOKEN, or ensure the Cortex operator token file exists.", "rax cortex status --json"));
    return 3;
  }
  if (!catalogRes.ok) {
    const errBody = extractErrorFields(await safeJson(catalogRes));
    stderr(`Cortex catalog error (${catalogRes.status}): ${errBody.message ?? errBody.error ?? catalogRes.statusText}`);
    return 1;
  }

  const catalogPayload = (await safeJson(catalogRes)) as { readonly ops?: readonly CortexOpCatalogItem[] } | null;
  const nounOps = (Array.isArray(catalogPayload?.ops) ? catalogPayload.ops : []).filter((op) => op.id.startsWith(`${noun}.`));

  // 5. Shorthand `rax cortex status` -> `status.get`, or noun-level help
  const effectiveVerb = verbArg === undefined && noun === "status" && !parsed.showHelp ? "get" : verbArg;
  if (effectiveVerb === undefined) {
    if (parsed.showHelp) {
      stdout(noun === "status" && nounOps.length === 1 ? renderOpHelp(nounOps[0]!) : renderNounHelp(noun, nounOps));
      return 0;
    }
    const firstVerb = nounOps[0]?.id.split(".")[1] ?? "list";
    stderr(formatHealError(`Missing verb for "rax cortex ${noun}".`, `Available verbs: ${nounOps.map((o) => o.id.split(".")[1]).join(", ") || "none"}`, `rax cortex ${noun} ${firstVerb} --help`));
    return 2;
  }

  const op = nounOps.find((item) => item.id === `${noun}.${effectiveVerb}`);
  if (op === undefined) {
    // The catalog is token-filtered: a verb hidden from it may still exist but need approval.
    const hiddenStatus = await probeHiddenOp(fetchFn, baseUrl, `${noun}.${effectiveVerb}`, token);
    if (hiddenStatus !== undefined) {
      stderr(
        formatHealError(
          `Requires approval (${hiddenStatus.status} ${hiddenStatus.code}) — ask the human or re-run with operator token.`,
          "Destructive operations require operator approval or an operator token.",
          `rax cortex ${noun} --help`,
        ),
      );
      return 3;
    }
    const availableVerbs = nounOps.map((o) => o.id.split(".")[1] ?? "").filter(Boolean);
    const { suggestion } = suggestVerb(effectiveVerb, availableVerbs);
    if (suggestion !== undefined) {
      const verbIdx = argv.indexOf(effectiveVerb);
      const tail = verbIdx >= 0 && verbIdx + 1 < argv.length ? ` ${argv.slice(verbIdx + 1).join(" ")}` : "";
      stderr(formatHealError(`Unknown verb "${effectiveVerb}" for "${noun}". Did you mean "${suggestion}"?`, undefined, `rax cortex ${noun} ${suggestion}${tail}`));
      return 2;
    }
    stderr(formatHealError(`Unknown verb "${effectiveVerb}" for "${noun}".`, `Available verbs: ${availableVerbs.join(", ") || "none"}`, `rax cortex ${noun} --help`));
    return 2;
  }

  // 6. Live brace-free --help for the op
  if (parsed.showHelp) {
    stdout(renderOpHelp(op));
    return 0;
  }

  // 6b. Item 267 healer: --offer on a non-offerable op (e.g. read or destructive op)
  if (parsed.offer && (op.offerable === false || (op.offerable === undefined && op.effect !== "write"))) {
    stderr(
      formatHealError(
        `"--offer" is for creation and configuration ops, not "${op.id}" (${op.effect}).`,
        undefined,
        `rax cortex ${noun} ${effectiveVerb} --json`,
      ),
    );
    return 2;
  }

  // 7. Assemble payload and execute POST /api/ops/:id
  const assembled = await assembleOpPayload({
    op,
    noun,
    verb: effectiveVerb,
    argv,
    inputSource: parsed.inputSource,
    extraPositionals,
    flags: parsed.flags,
    readStdin,
  });
  if (!assembled.ok) {
    stderr(assembled.error);
    return 2;
  }

  const execQuery = parsed.offer ? "?offer=true" : "";
  let execRes: Response;
  try {
    execRes = await fetchFn(`${baseUrl}/api/ops/${encodeURIComponent(op.id)}${execQuery}`, {
      method: "POST",
      headers: buildHeaders(token, true),
      body: JSON.stringify(assembled.payload),
    });
  } catch (err) {
    stderr(`Network error calling ${op.id}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const resBody = await safeJson(execRes);
  const errFields = extractErrorFields(resBody);

  if (execRes.status === 200) {
    if (resBody !== null && typeof resBody === "object" && (resBody as Record<string, unknown>).ok === false) {
      if (parsed.json) stdout(JSON.stringify(resBody, null, 2));
      else stderr(`Operation "${op.id}" failed: ${errFields.message ?? errFields.error ?? "ok=false"}`);
      return errFields.error === "invalid_input" ? 2 : 1;
    }
    if (parsed.offer && !parsed.json) {
      const rec = resBody !== null && typeof resBody === "object" ? (resBody as Record<string, unknown>) : {};
      const offerId = typeof rec.offerId === "string" ? rec.offerId : "pending";
      stdout(`Offered creation card for ${op.id} (offerId: ${offerId})`);
      return 0;
    }
    stdout(JSON.stringify(resBody, null, 2));
    return 0;
  }
  if (execRes.status === 400) {
    if (errFields.error === "not_offerable") {
      stderr(
        formatHealError(
          `"--offer" is for creation and configuration ops, not "${op.id}".`,
          undefined,
          `rax cortex ${noun} ${effectiveVerb} --json`,
        ),
      );
      return 2;
    }
    stderr(formatHealError(`Invalid input for "${op.id}": ${errFields.message ?? errFields.error ?? "bad request"}`, undefined, `rax cortex ${noun} ${effectiveVerb} --help`));
    return 2;
  }
  if (execRes.status === 401 || execRes.status === 403) {
    const codeLabel = errFields.error ?? (execRes.status === 401 ? "unauthorized" : "forbidden");
    stderr(formatHealError(`Access refused (${execRes.status} ${codeLabel}): ${errFields.message ?? "permission denied"}`, codeLabel === "approval_required" ? "Destructive operations require operator approval or an operator token." : undefined, `rax cortex ${noun} --help`));
    return 3;
  }
  if (execRes.status === 404) {
    const isNotFound = errFields.error === "not-found" || errFields.error === "not_found";
    const listCmd = noun === "status" ? "rax cortex status --json" : `rax cortex ${noun} list --json`;
    stderr(formatHealError(`Not found (${op.id}): ${errFields.message ?? errFields.error ?? "resource not found"}`, isNotFound ? `List existing ${noun} items to verify the identifier.` : undefined, listCmd));
    return 1;
  }

  stderr(`Cortex error (${execRes.status}) on "${op.id}": ${errFields.message ?? errFields.error ?? execRes.statusText}`);
  return 1;
}
