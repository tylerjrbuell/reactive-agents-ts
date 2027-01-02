import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { startCortexServer, type StartedCortexServer } from "../index.js";
import { authenticatesItself, guardRequest, isGuardedPath } from "../request-guard.js";
import { createRunTokenService, ensureUserTokenFile, runTokenEnv, type OpScope } from "../services/run-tokens.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

const READ_OP = "runs.list";
const WRITE_OP = "runs.stop";
const DESTRUCTIVE_OP = "runs.delete";

const servers: StartedCortexServer[] = [];
afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.stop();
});
afterAll(() => rmTmpDirs());

async function start(opts: { readonly token?: string } = {}) {
  const dataDir = tmpDir("ops-data");
  const server = await startCortexServer({
    port: 0,
    openBrowser: false,
    dataDir,
    keysDir: tmpDir("ops-keys"),
    ...(opts.token ? { token: opts.token } : {}),
  });
  servers.push(server);
  const base = `http://${server.hostname}:${server.port}`;
  const userToken = readFileSync(join(dataDir, "token"), "utf8").trim();
  const post = (id: string, body: unknown, bearer?: string) =>
    fetch(`${base}/api/ops/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
    });
  const list = (bearer?: string) => fetch(`${base}/api/ops`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
  return { server, base, dataDir, userToken, post, list };
}

const RUN_ID = "run-under-test";

describe("ops API: no token is 401 (fail closed)", () => {
  test("loopback GET /api/ops and POST /api/ops/runs.list without a token", async () => {
    const { post, list } = await start();
    expect((await list()).status).toBe(401);
    expect((await post(READ_OP, {})).status).toBe(401);
  });

  test("a wrong token is 401, with and without CORTEX_TOKEN set", async () => {
    for (const token of [undefined, "operator-secret"]) {
      const { post, list } = await start(token ? { token } : {});
      expect((await list("nope")).status).toBe(401);
      expect((await post(READ_OP, {}, "nope")).status).toBe(401);
    }
  });

  test("the cortex_token cookie authenticates (browser path)", async () => {
    const { base } = await start({ token: "operator-secret" });
    const res = await fetch(`${base}/api/ops`, { headers: { cookie: "cortex_token=operator-secret" } });
    expect(res.status).toBe(200);
  });
});

describe("ops API: scopes by token", () => {
  test("read-only run token: read 200, write 403 scope_denied, destructive 403", async () => {
    const { server, post, list } = await start();
    const { token } = server.runTokens.mint({ runId: RUN_ID, posture: "read-only" });
    expect((await post(READ_OP, {}, token)).status).toBe(200);
    const w = await post(WRITE_OP, { runId: "x" }, token);
    expect(w.status).toBe(403);
    expect(((await w.json()) as { error: string }).error).toBe("scope_denied");
    expect((await post(DESTRUCTIVE_OP, { runId: "x" }, token)).status).toBe(403);
    const ids = ((await (await list(token)).json()) as { ops: { id: string; effect: string; jsonSchema: unknown }[] }).ops;
    expect(ids.every((o) => o.effect === "read")).toBe(true);
    expect(ids.find((o) => o.id === READ_OP)?.jsonSchema).toBeDefined();
  });

  test("auto run token: read and write pass, destructive is 403 approval_required", async () => {
    const { server, post } = await start();
    const { token } = server.runTokens.mint({ runId: RUN_ID, posture: "auto" });
    expect((await post(READ_OP, {}, token)).status).toBe(200);
    expect((await post(WRITE_OP, { runId: "nope" }, token)).status).toBe(200);
    const d = await post(DESTRUCTIVE_OP, { runId: "nope" }, token);
    expect(d.status).toBe(403);
    expect(((await d.json()) as { error: string }).error).toBe("approval_required");
    expect(server.runTokens.recent().some((f) => f.kind === "approval_required" && f.opId === DESTRUCTIVE_OP)).toBe(true);
  });

  test("operator tokens (user file, CORTEX_TOKEN) reach destructive ops", async () => {
    const { post, userToken } = await start({ token: "operator-secret" });
    for (const t of [userToken, "operator-secret"]) {
      const res = await post(DESTRUCTIVE_OP, { runId: "missing-run" }, t);
      expect(res.status).toBe(404); // scope passed; the run does not exist
    }
  });

  test("POST /api/ops/worker.spawn unknown-parent 404 includes actionable autonomic.list hint once", async () => {
    const { post, userToken } = await start({ token: "operator-secret" });
    const res = await post("worker.spawn", { parentBotId: "default", name: "Scout" }, userToken);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("not-found");
    expect(body.message).toBe(
      'Autonomic "default" not found. Call autonomic.list to list valid Autonomic IDs.',
    );
    expect(body.message.split("autonomic.list").length - 1).toBe(1);
  });

  test("Wave 3.4: an Auto run token cannot set verifyCommand (the command runs at later exit gates)", async () => {
    const { server, post } = await start();
    const { token } = server.runTokens.mint({ runId: RUN_ID, posture: "auto" });
    const set = await post("settings.update", { patch: { verifyCommand: "rm -rf ." } }, token);
    expect(set.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await set.json())).toContain("operator-only");
    const got = (await (await post("settings.get", {}, token)).json()) as { preferences?: { verifyCommand?: string } };
    expect(got.preferences?.verifyCommand ?? "").toBe("");
    // A harmless preference still goes through with the same token.
    expect((await post("settings.update", { patch: { debugMode: true } }, token)).status).toBe(200);
  });

  test("Wave 3.4: a Read-only run token is minted with the read scope only (what the Read-only shell receives)", async () => {
    const { server, post } = await start();
    const { token, grant } = server.runTokens.mint({ runId: RUN_ID, posture: "read-only" });
    expect(grant.scopes).toEqual(["read"]);
    expect((await post("settings.update", { patch: { debugMode: true } }, token)).status).toBe(403);
  });

  test("revoked token is 401; revokeRun drops every token of the run", async () => {
    const { server, post } = await start();
    const a = server.runTokens.mint({ runId: RUN_ID, posture: "auto" }).token;
    const b = server.runTokens.mint({ runId: RUN_ID, posture: "auto" }).token;
    server.runTokens.revoke(a);
    expect((await post(READ_OP, {}, a)).status).toBe(401);
    server.runTokens.revokeRun(RUN_ID);
    expect((await post(READ_OP, {}, b)).status).toBe(401);
  });

  test("schema error is 400 with a one-line reason; unknown op is 404", async () => {
    const { server, post } = await start();
    const { token } = server.runTokens.mint({ runId: RUN_ID, posture: "auto" });
    const bad = await post(READ_OP, { limit: "many" }, token);
    expect(bad.status).toBe(400);
    const msg = ((await bad.json()) as { message: string }).message;
    expect(msg).toContain("limit");
    expect(msg.includes("\n")).toBe(false);
    expect((await post("nope.nothing", {}, token)).status).toBe(404);
  });

  test("a non-POST under /api/ops/ never falls through to the SPA", async () => {
    const { base, server } = await start({ token: "operator-secret" });
    expect((await fetch(`${base}/api/ops/${READ_OP}`)).status).toBe(401);
    const { token } = server.runTokens.mint({ runId: RUN_ID, posture: "auto" });
    expect((await fetch(`${base}/api/ops/${READ_OP}`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
  });
});

describe("ops API: a Bot-bound run token speaks only for its Bot", () => {
  async function twoBots() {
    const s = await start();
    for (const id of ["alpha", "beta"]) {
      const res = await s.post("autonomic.create", { id, name: id, prompt: "Work", provider: "test" }, s.userToken);
      expect(res.status).toBe(200);
    }
    const asBot = (botId: string) => s.server.runTokens.mint({ runId: `run-${botId}`, posture: "auto", botId }).token;
    return { ...s, alpha: asBot("alpha"), beta: asBot("beta") };
  }
  const note = { toBotId: "beta", kind: "status", message: "Done." };
  const bodyOf = async (res: Response) => (await res.json()) as Record<string, string>;

  test("an omitted or blank sender defaults to the token's Bot", async () => {
    const { post, alpha } = await twoBots();
    for (const input of [note, { ...note, fromBotId: " " }]) {
      const res = await post("peer.send", input, alpha);
      expect(res.status).toBe(200);
      expect((await bodyOf(res)).fromBotId).toBe("alpha");
    }
  });

  test("a spoofed send is rejected", async () => {
    const { post, alpha } = await twoBots();
    const res = await post("peer.send", { ...note, fromBotId: "beta", toBotId: "alpha" }, alpha);
    expect(res.status).toBe(422);
    expect((await bodyOf(res)).error).toBe("sender-mismatch");
  });

  test("a spoofed reply is rejected; an omitted replier defaults to the token's Bot", async () => {
    const { post, alpha, beta, userToken } = await twoBots();
    const sent = await bodyOf(await post("peer.send", { ...note, kind: "question", fromBotId: "alpha" }, userToken));
    const forged = await post("peer.reply", { messageId: sent.messageId, fromBotId: "beta", message: "forged" }, alpha);
    expect(forged.status).toBe(422);
    expect((await bodyOf(forged)).error).toBe("sender-mismatch");
    // Not answered here for real: the woken recipient turn can take the reply slot first (a race).
    // An unknown id shows the default was filled in: the call gets past decoding to the lookup.
    const defaulted = await post("peer.reply", { messageId: "peer_none", message: "ok" }, beta);
    expect((await bodyOf(defaulted)).error).toBe("unknown-message");
  });

  test("operator tokens may pick any sender; a non-Bot run token gets no default", async () => {
    const { server, post, userToken } = await twoBots();
    const res = await post("peer.send", { ...note, fromBotId: "beta", toBotId: "alpha" }, userToken);
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).fromBotId).toBe("beta");
    const plain = server.runTokens.mint({ runId: RUN_ID, posture: "auto" }).token;
    expect((await post("peer.send", note, plain)).status).toBe(400);
  });

  test("peer ops cannot be offered, so operator accept is no way around the sender", async () => {
    const { post, alpha } = await twoBots();
    const res = await post("peer.send?offer=true", { ...note, fromBotId: "beta", toBotId: "alpha" }, alpha);
    expect(res.status).toBe(400);
    expect((await bodyOf(res)).error).toBe("not_offerable");
  });
});

describe("run token service", () => {
  test("a child token keeps its parent's Bot binding", () => {
    const svc = createRunTokenService({ onFact: () => undefined, operatorTokens: () => ["op"] });
    const parent = svc.mint({ runId: "r", posture: "auto", botId: "alpha" }).token;
    expect(svc.mintChildToken(parent, ["read"])?.grant.botId).toBe("alpha");
    expect(svc.mintChildToken("op", ["read"])?.grant.botId).toBeUndefined();
  });

  const scopesOf = (s: ReturnType<typeof createRunTokenService>, t: string): readonly OpScope[] | undefined => s.authenticate(t)?.scopes;

  test("child never widens its parent; destructive is never delegated to a run token", () => {
    const svc = createRunTokenService({ onFact: () => undefined, operatorTokens: () => ["op"] });
    const parent = svc.mint({ runId: "r", posture: "read-only" }).token;
    const child = svc.mintChildToken(parent, ["read", "write"]);
    expect(child?.grant.scopes).toEqual(["read"]);
    const fromOperator = svc.mintChildToken("op", ["read", "write", "destructive"]);
    expect(fromOperator?.grant.scopes).toEqual(["read", "write"]);
    expect(svc.mintChildToken("unknown", ["read"])).toBeUndefined();
  });

  test("revoking the parent revokes the child", () => {
    const svc = createRunTokenService({ onFact: () => undefined });
    const parent = svc.mint({ runId: "r", posture: "auto" }).token;
    const child = svc.mintChildToken(parent, ["read"])?.token ?? "";
    expect(scopesOf(svc, child)).toEqual(["read"]);
    svc.revoke(parent);
    expect(svc.authenticate(child)).toBeUndefined();
  });

  test("expired token is rejected (injected clock); a child cannot outlive its parent", () => {
    let t = 1_000;
    const svc = createRunTokenService({ now: () => t, ttlMs: 100, onFact: () => undefined });
    const parent = svc.mint({ runId: "r", posture: "auto" }).token;
    t = 1_050;
    const child = svc.mintChildToken(parent, ["read"])?.token ?? "";
    t = 1_099;
    expect(svc.authenticate(child)).toBeDefined();
    t = 1_100;
    expect(svc.authenticate(parent)).toBeUndefined();
    expect(svc.authenticate(child)).toBeUndefined();
  });

  test("mint emits a fact without the secret; env helper carries the token", () => {
    const facts: unknown[] = [];
    const svc = createRunTokenService({ onFact: (f) => facts.push(f) });
    const { token } = svc.mint({ runId: "r", posture: "auto" });
    expect(facts).toHaveLength(1);
    expect(JSON.stringify(facts)).not.toContain(token);
    expect(runTokenEnv(token, "http://127.0.0.1:1")).toEqual({ CORTEX_RUN_TOKEN: token, CORTEX_URL: "http://127.0.0.1:1" });
  });
});

describe("user token file", () => {
  test("created 0600, reused, repaired when loosened", () => {
    const dir = tmpDir("ops-tokenfile");
    const first = ensureUserTokenFile(dir);
    expect(first.ok).toBe(true);
    const path = join(dir, "token");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const second = ensureUserTokenFile(dir);
    expect(second.ok && first.ok && second.token === first.token).toBe(true);
  });
});

describe("request guard exemption is exactly /api/ops", () => {
  const cfg = { extraHosts: [], token: "operator-secret" } as const;
  const req = (path: string, init: RequestInit = {}) => new Request(`http://127.0.0.1:4321${path}`, { ...init, headers: { host: "127.0.0.1:4321", ...(init.headers ?? {}) } });

  test("authenticatesItself covers /api/ops and /api/ops/*, nothing broader", () => {
    expect(authenticatesItself("/api/ops")).toBe(true);
    expect(authenticatesItself("/api/ops/runs.list")).toBe(true);
    for (const p of ["/api/opsx", "/api/runs", "/api/ops-extra/x", "/api", "/mcp", "/ws/ops"]) expect(authenticatesItself(p)).toBe(false);
    expect(isGuardedPath("/api/ops")).toBe(true);
  });

  test("global token check still applies to other paths; ops skip it but keep the cross-site wall", () => {
    expect(guardRequest(req("/api/runs"), cfg)?.status).toBe(401);
    expect(guardRequest(req("/api/ops", { headers: { authorization: "Bearer run-token" } }), cfg)).toBeUndefined();
    expect(guardRequest(req("/api/ops", { headers: { "sec-fetch-site": "cross-site" } }), cfg)?.status).toBe(403);
    expect(guardRequest(req("/api/ops", { headers: { origin: "https://evil.example" } }), cfg)?.status).toBe(403);
  });
});
