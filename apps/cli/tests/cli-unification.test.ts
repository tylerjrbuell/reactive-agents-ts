// Run: bun test apps/cli/tests/cli-unification.test.ts --timeout 15000
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitRouteFlags, tryCortexOp } from "../src/commands/cortex-route.js";
import { runAutonomicAlias, runBotUnified, runReflex } from "../src/commands/reflex.js";

const DEPRECATION =
  "rax autonomic is deprecated: use 'rax reflex' for stimulus rules, or 'rax bot' / 'rax cortex autonomic' for persistent bots.";

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "rax-unify-"));
  tempDirs.push(d);
  return d;
}

interface Mock {
  readonly url: string;
  readonly requests: string[];
}

async function startMock(): Promise<Mock> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") {
      res.end(JSON.stringify({ ops: [] }));
      return;
    }
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => res.end(JSON.stringify({ ok: true, items: [], received: JSON.parse(body || "{}") })));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((r) => server.close(() => r()));
  return `http://127.0.0.1:${port}`;
}

function envFor(url: string): NodeJS.ProcessEnv {
  return { CORTEX_URL: url, CORTEX_RUN_TOKEN: "test-token", CORTEX_DATA_DIR: tmp() };
}

async function capture(fn: () => Promise<void>): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const prev = process.exitCode;
  process.exitCode = 0;
  const logSpy = spyOn(console, "log").mockImplementation((...p: unknown[]) => void out.push(p.map(String).join(" ")));
  const errSpy = spyOn(console, "error").mockImplementation((...p: unknown[]) => void err.push(p.map(String).join(" ")));
  const writeSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  try {
    await fn();
    return { stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    writeSpy.mockRestore();
    process.exitCode = prev ?? 0;
  }
}

describe("splitRouteFlags", () => {
  test("strips --local and --url, keeps the rest in order", () => {
    expect(splitRouteFlags(["list", "--local", "--url", "http://x", "--json"])).toEqual({
      local: true,
      url: "http://x",
      rest: ["list", "--json"],
    });
    expect(splitRouteFlags(["list", "--url=http://y"]).url).toBe("http://y");
  });
});

describe("tryCortexOp", () => {
  test("returns undefined with zero network when no token", async () => {
    let calls = 0;
    const code = await tryCortexOp("reflex.list", {}, [], {
      env: { CORTEX_DATA_DIR: tmp() },
      homeDir: tmp(),
      fetchFn: (async () => {
        calls += 1;
        return new Response("{}");
      }) as unknown as typeof fetch,
    });
    expect(code).toBeUndefined();
    expect(calls).toBe(0);
  });

  test("maps 400 to 2 and 403 to 3", async () => {
    for (const [status, expected] of [[400, 2], [403, 3], [500, 1]] as const) {
      const lines: string[] = [];
      const code = await tryCortexOp("reflex.list", {}, [], {
        env: envFor("http://127.0.0.1:1"),
        stderr: (l) => lines.push(l),
        fetchFn: (async (_u: unknown, init?: RequestInit) =>
          init?.method === "GET"
            ? new Response("{}")
            : new Response(JSON.stringify({ message: "nope" }), { status })) as unknown as typeof fetch,
      });
      expect(code).toBe(expected);
      expect(lines.join("")).toContain("nope");
    }
  });
});

describe("rax reflex / autonomic / bot unification", () => {
  test("reflex list --json routes to reflex.list with pure JSON stdout", async () => {
    const mock = await startMock();
    const r = await capture(() => runReflex(["list", "--json", "--bot", "b1"], { env: envFor(mock.url) }));
    expect(mock.requests).toEqual(["GET /api/ops", "POST /api/ops/reflex.list"]);
    const parsed = JSON.parse(r.stdout) as { received: unknown };
    expect(parsed.received).toEqual({ autonomicId: "b1" });
  });

  test("bot list --json routes to autonomic.list", async () => {
    const mock = await startMock();
    const r = await capture(() => runBotUnified(["list", "--json"], { env: envFor(mock.url) }));
    expect(mock.requests).toContain("POST /api/ops/autonomic.list");
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true });
  });

  test("autonomic alias delegates; deprecation on stderr only, stdout pure JSON", async () => {
    const mock = await startMock();
    const r = await capture(() => runAutonomicAlias(["list", "--json"], { env: envFor(mock.url) }));
    expect(r.stderr).toContain(DEPRECATION);
    expect(r.stdout).not.toContain("deprecated");
    expect(mock.requests).toContain("POST /api/ops/reflex.list");
    expect(() => JSON.parse(r.stdout)).not.toThrow();
  });

  test("--local makes zero requests and runs the local path", async () => {
    const mock = await startMock();
    const dir = tmp();
    const r = await capture(() =>
      runReflex(["list", "--local", "--json", "--dir", dir], { env: envFor(mock.url) }),
    );
    expect(mock.requests).toHaveLength(0);
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    expect(r.stdout).not.toContain("received");
  });

  test("unreachable Cortex falls back to local", async () => {
    const url = await closedPortUrl();
    const dir = tmp();
    const r = await capture(() => runReflex(["list", "--json", "--dir", dir], { env: envFor(url) }));
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    expect(r.stdout).not.toContain("received");
  });

  test("bot list --local makes zero requests", async () => {
    const mock = await startMock();
    const dir = tmp();
    await capture(() => runBotUnified(["list", "--local", "--json", "--dir", dir], { env: envFor(mock.url) }));
    expect(mock.requests).toHaveLength(0);
  });
});
