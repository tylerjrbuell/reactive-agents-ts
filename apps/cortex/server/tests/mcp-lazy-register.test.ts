import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { ToolService } from "@reactive-agents/tools";
import { applySchema } from "../db/schema.js";
import { insertMcpServer, setMcpServerEnabled } from "../db/mcp-queries.js";
import { hydrateMcpServerLive, registerLazyMcpServersLive } from "../services/mcp-lazy-loader.js";

function makeDb(): Database {
  const db = new Database(":memory:");
  applySchema(db);
  return db;
}

type Fake = Record<string, unknown>;

/** Runs an effect against a fake ToolService built from `fake`. */
function runOn(fake: Fake) {
  return async <A, E>(eff: Effect.Effect<A, E, unknown>): Promise<A> =>
    Effect.runPromise(
      Effect.provideService(
        eff as Effect.Effect<A, E, ToolService>,
        ToolService,
        fake as unknown as Effect.Effect.Success<typeof ToolService>,
      ),
    );
}

function recorder(): { readonly registered: Array<Record<string, unknown>>; readonly fake: Fake } {
  const registered: Array<Record<string, unknown>> = [];
  return {
    registered,
    fake: {
      registerLazyMCPServer: (cfg: Record<string, unknown>) =>
        Effect.sync(() => {
          registered.push(cfg);
        }),
    },
  };
}

describe("registerLazyMcpServersLive", () => {
  it("registers enabled unloaded servers with the same config shape as hydrateMcpServerLive", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-trusted", {
      name: "docs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "docs-mcp"],
      trustAnnotations: true,
      readOnly: ["search"],
      defaultRiskLevel: "low",
    });
    insertMcpServer(db, "srv-plain", { name: "raw", transport: "stdio", command: "npx", args: ["-y", "raw-mcp"] });

    const reg = recorder();
    const names = await registerLazyMcpServersLive(db, "auto", new Set(), runOn(reg.fake));
    expect([...names].sort()).toEqual(["docs", "raw"]);
    expect(reg.registered).toHaveLength(2);
    const docs = reg.registered.find((c) => c.name === "docs");
    expect(docs?.trustAnnotations).toBe(true);
    expect(docs?.readOnly).toEqual(["search"]);
    expect(docs?.defaultRiskLevel).toBe("low");
    const raw = reg.registered.find((c) => c.name === "raw");
    expect(raw?.trustAnnotations).toBeUndefined();
    expect(raw?.readOnly).toBeUndefined();

    // Parity with the load_mcp_server connect path.
    const connected: Array<Record<string, unknown>> = [];
    await hydrateMcpServerLive(
      db,
      "srv-trusted",
      runOn({
        connectMCPServer: (cfg: Record<string, unknown>) => {
          connected.push(cfg);
          return Effect.succeed({ name: String(cfg.name), tools: [] });
        },
      }),
    );
    expect(docs).toEqual(connected[0]);
    db.close();
  });

  it("also registers under read-only posture", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-a", { name: "a", transport: "stdio", command: "npx", args: ["a"] });
    const reg = recorder();
    expect(await registerLazyMcpServersLive(db, "read-only", new Set(), runOn(reg.fake))).toEqual(["a"]);
    db.close();
  });

  it("skips explicit posture, disabled servers, loaded servers and servers with no inferable transport", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-off", { name: "off", transport: "stdio", command: "npx", args: ["x"] });
    setMcpServerEnabled(db, "srv-off", false);
    insertMcpServer(db, "srv-loaded", { name: "loaded", transport: "stdio", command: "npx", args: ["y"] });
    insertMcpServer(db, "srv-bare", { name: "bare" });
    insertMcpServer(db, "srv-ok", { name: "ok", transport: "stdio", command: "npx", args: ["z"] });

    const reg = recorder();
    expect(await registerLazyMcpServersLive(db, "explicit", new Set(), runOn(reg.fake))).toEqual([]);
    expect(reg.registered).toHaveLength(0);

    const names = await registerLazyMcpServersLive(db, "auto", new Set(["srv-loaded"]), runOn(reg.fake));
    expect(names).toEqual(["ok"]);
    expect(reg.registered.map((c) => c.name)).toEqual(["ok"]);
    db.close();
  });

  it("is a no-op when ToolService has no registerLazyMCPServer", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-a", { name: "a", transport: "stdio", command: "npx", args: ["a"] });
    expect(await registerLazyMcpServersLive(db, "auto", new Set(), runOn({}))).toEqual([]);
    db.close();
  });

  it("never throws when registration or the runtime fails", async () => {
    const db = makeDb();
    insertMcpServer(db, "srv-a", { name: "a", transport: "stdio", command: "npx", args: ["a"] });
    insertMcpServer(db, "srv-b", { name: "b", transport: "stdio", command: "npx", args: ["b"] });
    const dying = async (): Promise<never> => {
      throw new Error("runtime disposed");
    };
    expect(await registerLazyMcpServersLive(db, "auto", new Set(), dying)).toEqual([]);

    // One failing server does not stop the others.
    let calls = 0;
    const flaky = runOn({
      registerLazyMCPServer: (cfg: Record<string, unknown>) =>
        Effect.suspend(() => {
          calls += 1;
          return cfg.name === "a" ? Effect.die(new Error("boom")) : Effect.void;
        }),
    });
    expect(await registerLazyMcpServersLive(db, "auto", new Set(), flaky)).toEqual(["b"]);
    expect(calls).toBe(2);
    db.close();
  });
});
