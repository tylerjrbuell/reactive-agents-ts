// Run: bun test apps/cli/tests/cortex-ops-aliases.test.ts --timeout 15000
import { describe, expect, it } from "bun:test";
import { runCortexOps } from "../src/commands/cortex-ops.js";
import type { CortexOpCatalogItem } from "../src/commands/cortex-ops-schema.js";

const CATALOG: readonly CortexOpCatalogItem[] = [
  {
    id: "autonomic.list",
    summary: "List autonomic agents.",
    effect: "read",
    jsonSchema: { type: "object", properties: {} },
  },
  {
    id: "autonomic.get",
    summary: "Inspect an autonomic agent.",
    effect: "read",
    jsonSchema: {
      type: "object",
      properties: { autonomicId: { type: "string" } },
      required: ["autonomicId"],
    },
  },
  {
    id: "reflex.get",
    summary: "Inspect a reflex.",
    effect: "read",
    jsonSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    id: "reflex.update",
    summary: "Update a reflex.",
    effect: "write",
    jsonSchema: {
      type: "object",
      properties: { id: { type: "string" }, reflexId: { type: "string" } },
    },
  },
];

interface Call {
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
}

function makeFetch(
  probeStatus: number,
  calls: Call[],
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, url, body });
    const json = (status: number, payload: unknown): Response =>
      new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
    if (method === "GET") return json(200, { ops: CATALOG });
    if (url.endsWith("/api/ops/autonomic.delete") || url.endsWith("/api/ops/autonomic.dlete")) {
      if (probeStatus === 403) return json(403, { error: "approval_required", message: "needs approval" });
      return json(404, { error: "not_found", message: "unknown op" });
    }
    return json(200, { ok: true, received: body });
  }) as typeof fetch;
}

async function run(argv: readonly string[], probeStatus = 404) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCortexOps(argv, {
    env: { CORTEX_RUN_TOKEN: "run-token" },
    homeDir: "/nonexistent",
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    fetchFn: makeFetch(probeStatus, calls),
  });
  return { code, out: out.join("\n"), err: err.join("\n"), calls };
}

describe("hidden verb approval probe", () => {
  it("exits 3 with approval wording when POST refuses a verb hidden from the catalog", async () => {
    const r = await run(["autonomic", "delete", "abc"], 403);
    expect(r.code).toBe(3);
    expect(r.err).toContain("Requires approval (403 approval_required)");
    expect(r.err).not.toContain("Unknown verb");
  });

  it("keeps exit 2 and the healer suggestion for a genuine typo", async () => {
    const r = await run(["autonomic", "dlete", "abc"], 404);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Unknown verb");
  });
});

describe("id flag alias normalisation", () => {
  it("maps --bot-id and --id onto autonomicId", async () => {
    const a = await run(["autonomic", "get", "--bot-id", "x1"]);
    expect(a.code).toBe(0);
    expect(a.calls.at(-1)?.body).toEqual({ autonomicId: "x1" });
    const b = await run(["autonomic", "get", "--id", "x2"]);
    expect(b.code).toBe(0);
    expect(b.calls.at(-1)?.body).toEqual({ autonomicId: "x2" });
  });

  it("maps --reflex-id and --autonomic-id onto id", async () => {
    const a = await run(["reflex", "get", "--reflex-id", "r1"]);
    expect(a.code).toBe(0);
    expect(a.calls.at(-1)?.body).toEqual({ id: "r1" });
    const b = await run(["reflex", "get", "--autonomic-id", "r2"]);
    expect(b.calls.at(-1)?.body).toEqual({ id: "r2" });
  });

  it("does nothing when the schema is ambiguous", async () => {
    const r = await run(["reflex", "update", "--trigger-id", "t1"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Unknown flag");
  });

  it("never overwrites an explicitly supplied canonical flag", async () => {
    const r = await run(["autonomic", "get", "--autonomic-id", "keep", "--id", "other"]);
    expect(r.calls.at(-1)?.body).toBeUndefined();
    expect(r.code).toBe(2);
  });
});
