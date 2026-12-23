// Run: bun test apps/cli/tests/cortex-ops-cli.test.ts --timeout 15000
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCortexArgv } from "../src/commands/cortex.js";
import {
  isOpsInvocation,
  resolveCortexToken,
  resolveCortexUrl,
  runCortexOps,
} from "../src/commands/cortex-ops.js";
import type { CortexOpCatalogItem } from "../src/commands/cortex-ops-schema.js";

const MOCK_CATALOG: readonly CortexOpCatalogItem[] = [
  {
    id: "status.get",
    summary: "Return Cortex server status and version.",
    effect: "read",
    jsonSchema: { type: "object", properties: {} },
  },
  {
    id: "runs.list",
    summary: "List recent agent runs.",
    effect: "read",
    offerable: false,
    jsonSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "Maximum runs to return." },
        activeOnly: { type: "boolean", description: "Filter to running items." },
        tags: { type: "array", items: { type: "string" }, description: "Tag filter list." },
        status: { type: "string", enum: ["running", "completed", "failed"] },
      },
    },
  },
  {
    id: "runs.get",
    summary: "Fetch one run by ID.",
    effect: "read",
    jsonSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Run identifier." },
      },
      required: ["id"],
    },
  },
  {
    id: "runs.delete",
    summary: "Permanently delete a run.",
    effect: "destructive",
    jsonSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Run identifier." },
      },
      required: ["id"],
    },
  },
  {
    id: "autonomic.get",
    summary: "Inspect an autonomic agent definition.",
    effect: "read",
    jsonSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Autonomic agent identifier." },
      },
      required: ["id"],
    },
  },
  {
    id: "autonomic.create",
    summary: "Create a new autonomic agent.",
    effect: "write",
    offerable: true,
    jsonSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Display name." },
        enabled: { type: "boolean", description: "Start enabled." },
      },
      required: ["name"],
    },
  },
];

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly auth?: string;
  readonly body?: unknown;
}

const VALID_OPERATOR_TOKEN = "op-secret-token";
const VALID_RUN_TOKEN = "run-scoped-token";

let server: Server;
let baseUrl: string;
let requests: RecordedRequest[] = [];
let tempDir: string;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "rax-cortex-ops-test-"));

  server = createServer(async (req, res) => {
    const url = req.url ?? "/";
    const method = req.method ?? "GET";
    const auth = req.headers.authorization;
    const rawBody = method === "POST" ? await readBody(req) : "";
    const parsedBody = rawBody ? (JSON.parse(rawBody) as unknown) : undefined;
    requests.push({ method, path: url, auth, body: parsedBody });

    const bearer = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : undefined;
    if (bearer !== VALID_OPERATOR_TOKEN && bearer !== VALID_RUN_TOKEN) {
      sendJson(res, 401, { error: "unauthorized", message: "Missing or invalid Bearer token." });
      return;
    }

    const parsedUrl = new URL(url, "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    const isOfferQuery = parsedUrl.searchParams.get("offer") === "true";

    if (method === "GET" && pathname === "/api/ops") {
      sendJson(res, 200, { ops: MOCK_CATALOG });
      return;
    }

    if (method === "POST" && pathname.startsWith("/api/ops/")) {
      const opId = decodeURIComponent(pathname.slice("/api/ops/".length));
      const body = (parsedBody ?? {}) as Record<string, unknown>;

      if (isOfferQuery) {
        const entry = MOCK_CATALOG.find((item) => item.id === opId);
        if (!entry) {
          sendJson(res, 404, { error: `Unknown op "${opId}".` });
          return;
        }
        if (entry.offerable !== true) {
          sendJson(res, 400, { error: "not_offerable", message: `"${opId}" is not offerable.` });
          return;
        }
        sendJson(res, 200, {
          offered: true,
          offerId: "offer_cli_001",
          opId,
          summary: `Create a new autonomic agent (${String(body.name ?? "unnamed")})`,
          message: "Offered creation card in Cortex UI for user confirmation.",
        });
        return;
      }

      if (opId === "status.get") {
        sendJson(res, 200, { ok: true, status: "running", version: "0.22.0" });
        return;
      }
      if (opId === "runs.list") {
        sendJson(res, 200, { ok: true, runs: [{ id: "run_1" }], filters: body });
        return;
      }
      if (opId === "runs.delete") {
        if (bearer === VALID_RUN_TOKEN) {
          sendJson(res, 403, {
            error: "approval_required",
            message: '"runs.delete" is destructive; a run token cannot call it without approval.',
          });
          return;
        }
        sendJson(res, 200, { ok: true, deleted: body.id });
        return;
      }
      if (opId === "autonomic.get") {
        if (body.id === "missing_bot") {
          sendJson(res, 404, { error: "not-found", message: "Autonomic agent missing_bot not found." });
          return;
        }
        if (!body.id) {
          sendJson(res, 400, { error: "invalid_input", message: "id: is missing" });
          return;
        }
        sendJson(res, 200, { ok: true, agent: { id: body.id } });
        return;
      }
      if (opId === "autonomic.create") {
        sendJson(res, 200, { ok: true, created: body });
        return;
      }
      sendJson(res, 404, { error: `Unknown op "${opId}".` });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  rmSync(tempDir, { recursive: true, force: true });
});

async function execCli(
  argv: readonly string[],
  overrides: {
    readonly env?: NodeJS.ProcessEnv;
    readonly stdin?: string;
  } = {},
): Promise<{ readonly code: number; readonly out: string; readonly err: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const code = await runCortexOps(argv, {
    env: overrides.env ?? { CORTEX_URL: baseUrl, CORTEX_TOKEN: VALID_OPERATOR_TOKEN },
    homeDir: tempDir,
    stdout: (line) => outLines.push(line),
    stderr: (line) => errLines.push(line),
    readStdin: async () => overrides.stdin ?? "{}",
  });
  return { code, out: outLines.join("\n"), err: errLines.join("\n") };
}

describe("rax cortex ops HTTP client", () => {
  it("routes `rax cortex status` shorthand to status.get and returns exit 0", async () => {
    requests = [];
    const res = await execCli(["status"]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out)).toMatchObject({ ok: true, status: "running" });
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /api/ops",
      "POST /api/ops/status.get",
    ]);
  });

  it("executes `rax cortex runs list --json` with kebab->camelCase and type coercion", async () => {
    requests = [];
    const res = await execCli([
      "runs",
      "list",
      "--limit",
      "5",
      "--active-only",
      "--tags",
      "alpha,beta",
      "--json",
    ]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.out) as { readonly filters: Record<string, unknown> };
    expect(parsed.filters).toEqual({
      limit: 5,
      activeOnly: true,
      tags: ["alpha", "beta"],
    });
  });

  it("recovers single positional identifier in `rax cortex autonomic get <id>`", async () => {
    requests = [];
    const res = await execCli(["autonomic", "get", "bot_123", "--json"]);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out)).toMatchObject({ ok: true, agent: { id: "bot_123" } });
    expect(requests[1]?.body).toEqual({ id: "bot_123" });
  });

  it("supports `--input @file.json` and `--input -` (stdin JSON)", async () => {
    const inputFile = join(tempDir, "create-agent.json");
    writeFileSync(inputFile, JSON.stringify({ name: "file-agent", enabled: true }), "utf8");

    const fromFile = await execCli(["autonomic", "create", "--input", `@${inputFile}`, "--json"]);
    expect(fromFile.code).toBe(0);
    expect(JSON.parse(fromFile.out)).toMatchObject({
      ok: true,
      created: { name: "file-agent", enabled: true },
    });

    const fromStdin = await execCli(["autonomic", "create", "--input", "-", "--json"], {
      stdin: JSON.stringify({ name: "stdin-agent", enabled: false }),
    });
    expect(fromStdin.code).toBe(0);
    expect(JSON.parse(fromStdin.out)).toMatchObject({
      ok: true,
      created: { name: "stdin-agent", enabled: false },
    });
  });

  it("renders brace-free plain-prose `--help` from live /api/ops schema", async () => {
    const res = await execCli(["runs", "list", "--help"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("rax cortex runs list");
    expect(res.out).toContain("Effect: read");
    expect(res.out).toContain("--limit");
    expect(res.out).toContain("--active-only");
    expect(res.out).toContain("one of: running, completed, failed");
    expect(res.out).not.toContain("{");
    expect(res.out).not.toContain("}");
  });
});

describe("rax cortex auth precedence and exit codes", () => {
  it("resolves token precedence: CORTEX_RUN_TOKEN > CORTEX_TOKEN > 0600 file", () => {
    const dataDir = join(tempDir, "cortex-data");
    const tokenPath = join(dataDir, "token");
    writeFileSync(join(tempDir, "token"), "unused-root-token\n", "utf8");
    const subDir = mkdtempSync(join(tempDir, "data-"));
    const fileTokenPath = join(subDir, "token");
    writeFileSync(fileTokenPath, "  file-operator-token \n", { mode: 0o600 });
    chmodSync(fileTokenPath, 0o600);

    expect(
      resolveCortexToken({
        CORTEX_RUN_TOKEN: "run-first",
        CORTEX_TOKEN: "env-second",
        CORTEX_DATA_DIR: subDir,
      }),
    ).toBe("run-first");

    expect(
      resolveCortexToken({
        CORTEX_TOKEN: "env-second",
        CORTEX_DATA_DIR: subDir,
      }),
    ).toBe("env-second");

    expect(
      resolveCortexToken({
        CORTEX_DATA_DIR: subDir,
      }),
    ).toBe("file-operator-token");

    expect(tokenPath).toContain("cortex-data");
    expect(resolveCortexUrl("http://127.0.0.1:9999/", { CORTEX_URL: "http://127.0.0.1:5555" })).toBe(
      "http://127.0.0.1:9999",
    );
    expect(resolveCortexUrl(undefined, { CORTEX_URL: "http://127.0.0.1:5555/" })).toBe(
      "http://127.0.0.1:5555",
    );
    expect(resolveCortexUrl(undefined, {})).toBe("http://127.0.0.1:4321");
  });

  it("returns exit 3 on 401 unauthorized and 403 approval_required", async () => {
    const unauth = await execCli(["status"], {
      env: { CORTEX_URL: baseUrl, CORTEX_TOKEN: "wrong-token" },
    });
    expect(unauth.code).toBe(3);
    expect(unauth.err).toContain("401");

    const forbidden = await execCli(["runs", "delete", "run_1"], {
      env: { CORTEX_URL: baseUrl, CORTEX_RUN_TOKEN: VALID_RUN_TOKEN },
    });
    expect(forbidden.code).toBe(3);
    expect(forbidden.err).toContain("approval_required");
  });

  it("returns exit 1 on 404 not-found with next: list suggestion and exit 2 on 400", async () => {
    const notFound = await execCli(["autonomic", "get", "missing_bot"]);
    expect(notFound.code).toBe(1);
    const nfLines = notFound.err.trim().split("\n");
    expect(nfLines.length).toBeLessThanOrEqual(3);
    expect(nfLines[nfLines.length - 1]).toBe("next: rax cortex autonomic list --json");

    const badInput = await execCli(["autonomic", "get"]);
    expect(badInput.code).toBe(2);
    const badLines = badInput.err.trim().split("\n");
    expect(badLines.length).toBeLessThanOrEqual(3);
    expect(badLines[badLines.length - 1]).toBe("next: rax cortex autonomic get --help");
  });
});

describe("Item 267 deterministic CLI healer", () => {
  it("blocks <placeholder> tokens before HTTP with exit 2 and <=3 lines ending in next:", async () => {
    requests = [];
    const res = await execCli(["runs", "get", "<run-id>"]);
    expect(res.code).toBe(2);
    expect(requests.length).toBe(0);
    const lines = res.err.trim().split("\n");
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines[lines.length - 1]).toBe("next: rax cortex runs list --json");
  });

  it("heals --slug flag synonym to --id with copy-pasteable next: command", async () => {
    const res = await execCli(["autonomic", "get", "--slug", "bot_123"]);
    expect(res.code).toBe(2);
    const lines = res.err.trim().split("\n");
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines[lines.length - 1]).toBe("next: rax cortex autonomic get --id bot_123");
  });

  it("heals flag typos (Levenshtein <= 2) with copy-pasteable next: command", async () => {
    const res = await execCli(["runs", "list", "--limt", "10"]);
    expect(res.code).toBe(2);
    const lines = res.err.trim().split("\n");
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines[lines.length - 1]).toBe("next: rax cortex runs list --limit 10");
  });

  it("heals noun synonyms and typos before HTTP with <=3 lines ending in next:", async () => {
    requests = [];
    const syn = await execCli(["bot", "list", "--json"]);
    expect(syn.code).toBe(2);
    expect(requests.length).toBe(0);
    const synLines = syn.err.trim().split("\n");
    expect(synLines.length).toBeLessThanOrEqual(3);
    expect(synLines[synLines.length - 1]).toBe("next: rax cortex autonomic list --json");

    const typo = await execCli(["runz", "list"]);
    expect(typo.code).toBe(2);
    const typoLines = typo.err.trim().split("\n");
    expect(typoLines.length).toBeLessThanOrEqual(3);
    expect(typoLines[typoLines.length - 1]).toBe("next: rax cortex runs list");
  });

  it("heals trigger/automation nouns to reflex and bot to autonomic", async () => {
    requests = [];
    for (const [noun, canonical] of [
      ["trigger", "reflex"],
      ["automation", "reflex"],
      ["automations", "reflex"],
      ["bot", "autonomic"],
    ] as const) {
      const res = await execCli([noun, "list"]);
      expect(res.code).toBe(2);
      const lines = res.err.trim().split("\n");
      expect(lines[lines.length - 1]).toBe(`next: rax cortex ${canonical} list`);
    }
    expect(requests.length).toBe(0);
  });

  it("heals verb synonyms and typos with <=3 lines ending in next:", async () => {
    const syn = await execCli(["runs", "ls", "--json"]);
    expect(syn.code).toBe(2);
    const synLines = syn.err.trim().split("\n");
    expect(synLines.length).toBeLessThanOrEqual(3);
    expect(synLines[synLines.length - 1]).toBe("next: rax cortex runs list --json");

    const typo = await execCli(["runs", "lst"]);
    expect(typo.code).toBe(2);
    const typoLines = typo.err.trim().split("\n");
    expect(typoLines.length).toBeLessThanOrEqual(3);
    expect(typoLines[typoLines.length - 1]).toBe("next: rax cortex runs list");
  });
});

describe("Wave 3.4c --offer creation-card support", () => {
  it("sends ?offer=true with --json and prints pure JSON offer payload", async () => {
    requests = [];
    const res = await execCli(["autonomic", "create", "--offer", "--name", "Daily Digest", "--json"]);
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    const parsed = JSON.parse(res.out) as { offered: boolean; offerId: string; opId: string };
    expect(parsed.offered).toBe(true);
    expect(parsed.offerId).toBe("offer_cli_001");
    expect(parsed.opId).toBe("autonomic.create");

    const catalogReq = requests.find((r) => r.method === "GET");
    expect(catalogReq?.path).toBe("/api/ops?offer=true");
    const postReq = requests.find((r) => r.method === "POST");
    expect(postReq?.path).toBe("/api/ops/autonomic.create?offer=true");
    expect(postReq?.body).toEqual({ name: "Daily Digest" });
  });

  it("prints human-readable confirmation when --offer is used without --json", async () => {
    const res = await execCli(["autonomic", "create", "--offer", "--name", "Daily Digest"]);
    expect(res.code).toBe(0);
    expect(res.out.trim()).toBe("Offered creation card for autonomic.create (offerId: offer_cli_001)");
  });

  it("heals --offer on a non-offerable read op with a crisp 2-line hint", async () => {
    requests = [];
    const res = await execCli(["runs", "list", "--offer"]);
    expect(res.code).toBe(2);
    const lines = res.err.trim().split("\n");
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain("creation and configuration ops");
    expect(lines[1]).toBe("next: rax cortex runs list --json");
    expect(requests.some((r) => r.method === "POST")).toBe(false);
  });

  it("documents --offer in brace-free --help for offerable ops", async () => {
    const res = await execCli(["autonomic", "create", "--help"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("--offer");
    expect(res.out).not.toContain("{");
    expect(res.out).not.toContain("}");
  });
});

describe("existing rax cortex launcher flags remain unbroken", () => {
  it("keeps launcher invocations off the ops route and parses all launcher flags", () => {
    expect(isOpsInvocation([])).toBe(false);
    expect(isOpsInvocation(["--port", "4321", "--no-open"])).toBe(false);
    expect(isOpsInvocation(["--mcp", "--mcp-scopes", "read,write"])).toBe(false);
    expect(isOpsInvocation(["--help"])).toBe(false);

    expect(isOpsInvocation(["status"])).toBe(true);
    expect(isOpsInvocation(["--url", "http://127.0.0.1:4321", "status"])).toBe(true);

    expect(
      parseCortexArgv(["--port", "4399", "--mcp", "--mcp-scopes", "read,write", "--no-open"]),
    ).toMatchObject({
      port: 4399,
      mcp: true,
      mcpScopes: ["read", "write"],
      noOpen: true,
    });
  });
});
