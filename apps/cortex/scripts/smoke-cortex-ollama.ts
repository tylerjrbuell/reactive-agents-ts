#!/usr/bin/env bun
/**
 * Repeatable Local-Ollama E2E Smoke Harness for Cortex (Item 186).
 *
 * Boots an isolated Cortex server on an ephemeral port backed by a fresh temp SQLite DB,
 * executes 5 fast live-Ollama + Cortex API smoke assertions, prints a crisp PASS/FAIL table,
 * and cleans up the server and temp files unconditionally in `finally`.
 *
 * Usage:
 *   bun apps/cortex/scripts/smoke-cortex-ollama.ts [--model mimo-v2.6:latest] [--require-ollama]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCortexServer, type StartedCortexServer } from "../server/index.js";
import { defaultCortexConfig } from "../server/types.js";
import { openDatabase } from "../server/db/schema.js";
import { availableLazyServers } from "../server/services/mcp-lazy-loader.js";

const DEFAULT_MODEL = "mimo-v2.6:latest";
const DEFAULT_OLLAMA_ENDPOINT = process.env.OLLAMA_ENDPOINT?.trim() || "http://127.0.0.1:11434";

interface CliArgs {
  readonly model: string;
  readonly requireOllama: boolean;
  readonly ollamaEndpoint: string;
}

interface CheckResult {
  readonly id: number;
  readonly name: string;
  readonly passed: boolean;
  readonly elapsedMs: number;
  readonly detail: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let model = DEFAULT_MODEL;
  let requireOllama = false;
  let ollamaEndpoint = DEFAULT_OLLAMA_ENDPOINT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--require-ollama") {
      requireOllama = true;
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[++i]!;
    } else if (arg?.startsWith("--model=")) {
      model = arg.slice("--model=".length);
    } else if (arg === "--ollama-endpoint" && argv[i + 1]) {
      ollamaEndpoint = argv[++i]!;
    } else if (arg?.startsWith("--ollama-endpoint=")) {
      ollamaEndpoint = arg.slice("--ollama-endpoint=".length);
    }
  }
  return { model, requireOllama, ollamaEndpoint: ollamaEndpoint.replace(/\/+$/, "") };
}

async function checkOllamaReachable(
  endpoint: string,
  model: string,
): Promise<{ readonly ok: true; readonly models: string[] } | { readonly ok: false; readonly reason: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${endpoint}/api/tags`, { signal: controller.signal });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status} from ${endpoint}/api/tags` };
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    const models = (data.models ?? []).map((m) => m.name ?? "").filter(Boolean);
    if (!models.includes(model)) {
      return {
        ok: false,
        reason: `Model "${model}" not pulled in local Ollama (available: ${models.slice(0, 6).join(", ") || "none"})`,
      };
    }
    return { ok: true, models };
  } catch (err) {
    return { ok: false, reason: `Ollama unreachable at ${endpoint}: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
  }
}

async function jsonFetch<T>(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<{ readonly status: number; readonly body: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body: body as T };
}

async function runCheck(id: number, name: string, fn: () => Promise<string>): Promise<CheckResult> {
  const started = performance.now();
  try {
    const detail = await fn();
    return { id, name, passed: true, elapsedMs: Math.round(performance.now() - started), detail };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { id, name, passed: false, elapsedMs: Math.round(performance.now() - started), detail };
  }
}

function printTable(results: readonly CheckResult[], totalMs: number, model: string): void {
  const header = `\nCortex Local-Ollama E2E Smoke Harness (model=${model})\n`;
  const sep = "+----+------------------------------------------+--------+----------+----------------------------------------------------+";
  const row = (c1: string, c2: string, c3: string, c4: string, c5: string) =>
    `| ${c1.padEnd(2)} | ${c2.padEnd(40)} | ${c3.padEnd(6)} | ${c4.padStart(8)} | ${c5.slice(0, 50).padEnd(50)} |`;
  console.log(header);
  console.log(sep);
  console.log(row("#", "Check", "Status", "Time", "Detail"));
  console.log(sep);
  for (const r of results) {
    console.log(
      row(
        String(r.id),
        r.name,
        r.passed ? "PASS" : "FAIL",
        `${r.elapsedMs}ms`,
        r.detail,
      ),
    );
  }
  console.log(sep);
  const passed = results.filter((r) => r.passed).length;
  console.log(`Summary: ${passed}/${results.length} passed in ${totalMs}ms\n`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const totalStart = performance.now();

  const probe = await checkOllamaReachable(args.ollamaEndpoint, args.model);
  if (!probe.ok) {
    if (args.requireOllama) {
      console.error(`[smoke-cortex-ollama] FAIL (--require-ollama): ${probe.reason}`);
      process.exit(1);
    }
    console.log(`[smoke-cortex-ollama] SKIP: ${probe.reason}`);
    process.exit(0);
  }

  const scratchDir = mkdtempSync(join(tmpdir(), "cortex-ollama-smoke-"));
  const dbPath = join(scratchDir, "cortex.db");
  let server: StartedCortexServer | undefined;
  let exitCode = 1;

  try {
    server = await startCortexServer({
      ...defaultCortexConfig,
      port: 0,
      dbPath,
      openBrowser: false,
      staticAssetsPath: undefined,
    });
    const baseUrl = `http://${server.hostname}:${server.port}`;

    const results: CheckResult[] = [];

    // 1. General Chat `auto` tool posture: answers a factual/tool prompt cleanly without discover-tools deadlock.
    results.push(
      await runCheck(1, "General Chat auto tool posture", async () => {
        const created = await jsonFetch<{ sessionId?: string; error?: string }>(baseUrl, "/api/chat/sessions", {
          method: "POST",
          body: JSON.stringify({
            name: "Smoke Auto Chat",
            provider: "ollama",
            model: args.model,
            toolPosture: "auto",
            maxIterations: 6,
            traceRuns: false,
          }),
        });
        if (created.status !== 200 || !created.body.sessionId) {
          throw new Error(`create session failed (${created.status}): ${JSON.stringify(created.body)}`);
        }
        const chatRes = await jsonFetch<{
          reply?: string;
          tokensUsed?: number;
          toolsUsed?: string[];
          error?: string;
        }>(baseUrl, `/api/chat/sessions/${created.body.sessionId}/chat`, {
          method: "POST",
          body: JSON.stringify({
            message: "What is the current price of Bitcoin in USD? If crypto-price or web-search is available use it; otherwise answer concisely in one sentence.",
          }),
        });
        if (chatRes.status !== 200 || typeof chatRes.body.reply !== "string" || chatRes.body.reply.trim().length === 0) {
          throw new Error(`chat failed (${chatRes.status}): ${JSON.stringify(chatRes.body)}`);
        }
        const tools = chatRes.body.toolsUsed ?? [];
        if (tools.length >= 4 && tools.every((t) => t === "discover-tools")) {
          throw new Error(`discover-tools deadlock detected (${tools.join(", ")})`);
        }
        return `reply=${chatRes.body.reply.trim().length}ch tools=[${tools.join(",") || "none"}]`;
      }),
    );

    // 2. Lazy MCP hint check: verifies availableLazyServers hint path (`load_mcp_server({ server })`).
    results.push(
      await runCheck(2, "Lazy MCP availableLazyServers hint", async () => {
        const reg = await jsonFetch<{ serverId?: string; name?: string; error?: string }>(baseUrl, "/api/mcp-servers", {
          method: "POST",
          body: JSON.stringify({
            name: "smoke-lazy-mcp",
            transport: "stdio",
            command: "echo",
            args: ["smoke"],
          }),
        });
        if (reg.status !== 200 || !reg.body.serverId) {
          throw new Error(`register MCP server failed (${reg.status}): ${JSON.stringify(reg.body)}`);
        }
        const checkDb = openDatabase(dbPath);
        try {
          const hints = availableLazyServers(checkDb);
          const match = hints.find((h) => h.name === "smoke-lazy-mcp");
          if (!match) throw new Error(`smoke-lazy-mcp missing from availableLazyServers (${JSON.stringify(hints)})`);
          if (match.loadToolName !== "load_mcp_server" || match.loadToolParam !== "server") {
            throw new Error(`unexpected lazy hint contract: ${JSON.stringify(match)}`);
          }
          return `${match.name} -> ${match.loadToolName}({ ${match.loadToolParam} })`;
        } finally {
          checkDb.close();
        }
      }),
    );

    // 3. Settings & Preferences parity: updates preference via /api/preferences and verifies persistence on read-back.
    results.push(
      await runCheck(3, "Settings & Preferences parity", async () => {
        const patch = await jsonFetch<{ preferences?: { debugMode?: boolean; runRetentionDays?: number }; updatedKeys?: string[]; error?: string }>(
          baseUrl,
          "/api/preferences",
          {
            method: "PATCH",
            body: JSON.stringify({ debugMode: true, runRetentionDays: 14 }),
          },
        );
        if (patch.status !== 200 || patch.body.preferences?.debugMode !== true || patch.body.preferences?.runRetentionDays !== 14) {
          throw new Error(`PATCH /api/preferences failed (${patch.status}): ${JSON.stringify(patch.body)}`);
        }
        const readBack = await jsonFetch<{ preferences?: { debugMode?: boolean; runRetentionDays?: number }; persisted?: boolean }>(
          baseUrl,
          "/api/preferences",
        );
        if (
          readBack.status !== 200 ||
          readBack.body.persisted !== true ||
          readBack.body.preferences?.debugMode !== true ||
          readBack.body.preferences?.runRetentionDays !== 14
        ) {
          throw new Error(`GET /api/preferences read-back mismatch: ${JSON.stringify(readBack.body)}`);
        }
        return `persisted=true debugMode=true retention=14d`;
      }),
    );

    // 4. Bot Home Chat + Trigger Test-Fire (0-token): creates Bot, verifies Home Chat, runs 0-token test-fire & firing log check.
    results.push(
      await runCheck(4, "Bot Home Chat + Trigger Test-Fire", async () => {
        const bot = await jsonFetch<{ autonomic?: { id: string }; error?: string }>(baseUrl, "/api/autonomics", {
          method: "POST",
          body: JSON.stringify({
            id: "smoke-bot",
            name: "Smoke Bot",
            provider: "ollama",
            model: args.model,
            toolPosture: "read-only",
          }),
        });
        if (bot.status !== 201 && bot.status !== 200) {
          throw new Error(`POST /api/autonomics failed (${bot.status}): ${JSON.stringify(bot.body)}`);
        }
        const homeChat = await jsonFetch<{ homeSessionId?: string; botId?: string; error?: string }>(
          baseUrl,
          "/api/autonomics/smoke-bot/home-chat",
        );
        if (homeChat.status !== 200 || !homeChat.body.homeSessionId) {
          throw new Error(`GET /api/autonomics/smoke-bot/home-chat failed (${homeChat.status}): ${JSON.stringify(homeChat.body)}`);
        }
        const trig = await jsonFetch<{ trigger?: { id: string }; error?: string }>(baseUrl, "/api/triggers", {
          method: "POST",
          body: JSON.stringify({
            autonomicId: "smoke-bot",
            name: "Smoke Ping Trigger",
            kind: "event",
            enabled: true,
            config: { eventName: "smoke.ping" },
            promptTemplate: "Handle {{event.name}} status={{event.payload.status}}",
          }),
        });
        if (trig.status !== 201 || !trig.body.trigger?.id) {
          throw new Error(`POST /api/triggers failed (${trig.status}): ${JSON.stringify(trig.body)}`);
        }
        const triggerId = trig.body.trigger.id;
        const sim = await jsonFetch<{
          matched?: boolean;
          outcome?: string;
          tokensUsed?: number;
          readOnly?: boolean;
          renderedPrompt?: string;
          error?: string;
        }>(baseUrl, "/api/triggers/simulate", {
          method: "POST",
          body: JSON.stringify({
            triggerId,
            sampleEvent: { name: "smoke.ping", payload: { status: "ok" } },
          }),
        });
        if (
          sim.status !== 200 ||
          sim.body.matched !== true ||
          sim.body.tokensUsed !== 0 ||
          sim.body.readOnly !== true ||
          sim.body.renderedPrompt !== "Handle smoke.ping status=ok"
        ) {
          throw new Error(`POST /api/triggers/simulate failed (${sim.status}): ${JSON.stringify(sim.body)}`);
        }
        const firings = await jsonFetch<{ firings?: unknown[] }>(
          baseUrl,
          `/api/triggers/firings?triggerId=${encodeURIComponent(triggerId)}`,
        );
        if (firings.status !== 200 || !Array.isArray(firings.body.firings)) {
          throw new Error(`GET /api/triggers/firings failed (${firings.status}): ${JSON.stringify(firings.body)}`);
        }
        return `home=${homeChat.body.homeSessionId.slice(0, 8)} matched=true tokens=0`;
      }),
    );

    // 5. Orchestrator delegate_plan / Worker Tidy check: verifies /api/autonomics/:id/workers/clear-completed & clean status.
    results.push(
      await runCheck(5, "Orchestrator Worker Tidy clear-completed", async () => {
        const wDone = await jsonFetch<{ worker?: { id: string }; error?: string }>(
          baseUrl,
          "/api/autonomics/smoke-bot/workers",
          {
            method: "POST",
            body: JSON.stringify({ name: "Completed Worker", slug: "completed-worker", status: "completed" }),
          },
        );
        const wRun = await jsonFetch<{ worker?: { id: string }; error?: string }>(
          baseUrl,
          "/api/autonomics/smoke-bot/workers",
          {
            method: "POST",
            body: JSON.stringify({ name: "Active Worker", slug: "active-worker", status: "running" }),
          },
        );
        if (wDone.status !== 201 || !wDone.body.worker?.id || wRun.status !== 201 || !wRun.body.worker?.id) {
          throw new Error(`spawn workers failed: done=${wDone.status} run=${wRun.status}`);
        }
        const cleared = await jsonFetch<{ clearedCount?: number; clearedIds?: string[]; error?: string }>(
          baseUrl,
          "/api/autonomics/smoke-bot/workers/clear-completed",
          { method: "POST" },
        );
        if (
          cleared.status !== 200 ||
          cleared.body.clearedCount !== 1 ||
          !cleared.body.clearedIds?.includes(wDone.body.worker.id)
        ) {
          throw new Error(`clear-completed failed (${cleared.status}): ${JSON.stringify(cleared.body)}`);
        }
        const remaining = await jsonFetch<{ workers?: Array<{ id: string; status: string }> }>(
          baseUrl,
          "/api/autonomics/smoke-bot/workers",
        );
        if (
          remaining.status !== 200 ||
          remaining.body.workers?.length !== 1 ||
          remaining.body.workers[0]?.id !== wRun.body.worker.id
        ) {
          throw new Error(`remaining workers mismatch: ${JSON.stringify(remaining.body)}`);
        }
        return `cleared=1 preserved=1(running)`;
      }),
    );

    const totalMs = Math.round(performance.now() - totalStart);
    printTable(results, totalMs, args.model);

    const allPassed = results.every((r) => r.passed);
    exitCode = allPassed ? 0 : 1;
  } finally {
    if (server) {
      await server.stop().catch(() => undefined);
    }
    rmSync(scratchDir, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

await main();
