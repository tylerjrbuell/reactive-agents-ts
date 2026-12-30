/**
 * Strictly headless Playwright E2E verification for Path C Cortex polish:
 * - 3-state Check receipt pill (1-line clamped, opens Inspector Receipt tab)
 * - Unified Inspector deterministic Check evidence rows (pass / fail / refused)
 * - Subtle One Log `branch_head` rewind divider (`Rewound to here`)
 * - Long MCP tool names & crowded Inspector drawer
 * Verified across Dark & Light themes at 1280x720 and 1440x900 with:
 * - 0 console errors / page errors
 * - 0 horizontal overflow
 * - 0 overlap between Inspector drawer and composer
 * - 0 leaked traces in `~/.reactive-agents/traces/`
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { builtUiProblem, chromiumAvailable, VIEWPORTS } from "../scripts/ui-bounds/run.js";
import { openDatabase } from "../server/db/schema.js";
import { appendChatTurn, createChatSession, getChatTurns, rewindChatTurns } from "../server/db/chat-queries.js";
import { RUN_RECEIPT_EVENT } from "../server/services/run-receipt.js";

const cortexRoot = resolve(new URL("..", import.meta.url).pathname);
const required = process.env.CORTEX_UI_BOUNDS_REQUIRE === "1";
const haveChromium = chromiumAvailable();

async function freePort(): Promise<number> {
  return await new Promise<number>((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      s.close(() => (port > 0 ? res(port) : rej(new Error("no free port"))));
    });
  });
}

function countRealHomeTraces(): number {
  const dir = join(homedir(), ".reactive-agents", "traces");
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).length;
}

const tail = (log: string): string => (existsSync(log) ? readFileSync(log, "utf8").slice(-1500) : "(no log)");

interface MeasuredRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
  readonly scrollWidth: number;
  readonly clientWidth: number;
}

interface MeasuredCell {
  readonly theme: "dark" | "light";
  readonly vw: number;
  readonly vh: number;
  readonly consoleErrors: readonly string[];
  readonly docOverflow: boolean;
  readonly bodyOverflow: boolean;
  readonly pill: MeasuredRect | null;
  readonly divider: MeasuredRect | null;
  readonly drawer: MeasuredRect | null;
  readonly checksPanel: MeasuredRect | null;
  readonly composer: MeasuredRect | null;
  readonly statuses: readonly (string | null)[];
}

/**
 * Isolated Playwright runner script executed in a fresh Bun subprocess so its `playwright-core`
 * Node driver never shares IPC state with earlier Playwright tests in the same `bun test` process.
 */
const PLAYWRIGHT_CELL_RUNNER = `
import { createRequire } from "node:module";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const req = createRequire(import.meta.url);
const cache = join(homedir(), ".bun/install/cache/playwright-core");
const candidates = ["playwright-core", ...(existsSync(cache) ? readdirSync(cache).map((d) => join(cache, d)) : [])];
let pw;
for (const c of candidates) {
  try { pw = req(c); break; } catch {}
}
if (!pw) throw new Error("playwright-core not found");

const base = process.env.PW_BASE;
const sessionId = process.env.PW_SESSION_ID;
const viewports = JSON.parse(process.env.PW_VIEWPORTS);
const results = [];

const browser = await pw.chromium.launch({ headless: true });
try {
  for (const theme of ["dark", "light"]) {
    for (const viewport of viewports) {
      const ctx = await browser.newContext({ viewport, reducedMotion: "reduce", locale: "en-US", timezoneId: "UTC" });
      const consoleErrors = [];
      try {
        const page = await ctx.newPage();
        page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
        page.on("pageerror", (err) => consoleErrors.push(err.message));
        page.on("response", (res) => { if (res.status() >= 400) consoleErrors.push(\`HTTP \${res.status()} \${res.url()}\`); });
        await page.addInitScript((t) => {
          localStorage.setItem("cortex-theme", t);
          document.addEventListener("DOMContentLoaded", () => { document.documentElement.dataset.theme = t; });
        }, theme);
        await page.goto(\`\${base}/chat?session=\${encodeURIComponent(sessionId)}\`, { waitUntil: "domcontentloaded" });
        await page.locator('[data-testid="branch-head-rewind-divider"]').waitFor({ timeout: 20_000 });
        await page.locator('[data-testid="turn-receipt-pill"]').waitFor({ timeout: 20_000 });
        await page.locator('[data-testid="turn-receipt-pill"]').click();
        await page.locator('[data-testid="receipt-checks-panel"]').waitFor({ timeout: 20_000 });
        await page.waitForTimeout(300);

        const geom = await page.evaluate(() => {
          const rectOf = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
          };
          const statuses = [...document.querySelectorAll('[data-testid="receipt-check-row"]')].map((el) => el.getAttribute("data-status"));
          return {
            vw: window.innerWidth,
            vh: window.innerHeight,
            docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            bodyOverflow: document.body.scrollWidth > document.body.clientWidth,
            pill: rectOf('[data-testid="turn-receipt-pill"]'),
            divider: rectOf('[data-testid="branch-head-rewind-divider"]'),
            drawer: rectOf('[data-testid="chat-trace-drawer"]'),
            checksPanel: rectOf('[data-testid="receipt-checks-panel"]'),
            composer: rectOf("[data-ra-composer-input]"),
            statuses,
          };
        });
        results.push({ theme, consoleErrors, ...geom });
      } finally {
        await ctx.close().catch(() => undefined);
      }
    }
  }
} finally {
  await browser.close().catch(() => undefined);
}
process.stdout.write(JSON.stringify(results));
`;

/** Kill a child and wait until it is gone (SIGKILL after 5 s). */
async function stop(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  if (proc.exitCode !== null) return;
  try {
    proc.kill();
  } catch {
    /* gone */
  }
  const timer = setTimeout(() => {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* gone */
    }
  }, 5000);
  await proc.exited;
  clearTimeout(timer);
}

function seedWorstCaseDb(dbPath: string): { readonly sessionId: string } {
  const db = openDatabase(dbPath);
  try {
    const sessionId = createChatSession(db, {
      name: "Path C worst-case audit",
      agentConfig: { provider: "test", model: "demo-model", enableTools: true },
    });

    // Exchange 1 (survives rewind)
    appendChatTurn(db, { sessionId, role: "user", content: "Inspect the release checklist.", tokensUsed: 8, ts: 1_700_000_001_000 });
    appendChatTurn(db, { sessionId, role: "assistant", content: "Checklist loaded from workspace.", tokensUsed: 12, ts: 1_700_000_002_000 });

    // Exchange 2 (will be rewound via One Log branch_head)
    appendChatTurn(db, { sessionId, role: "user", content: "Dropped branch prompt.", tokensUsed: 5, ts: 1_700_000_003_000 });
    appendChatTurn(db, { sessionId, role: "assistant", content: "Dropped branch reply.", tokensUsed: 5, ts: 1_700_000_004_000 });

    const before = getChatTurns(db, sessionId);
    rewindChatTurns(db, sessionId, before[2]!.id);

    // Exchange 3 (new branch after rewind) with long MCP tool name and 3-state Check receipt
    const runId = "run-pathc-worstcase-1";
    const longTool = "mcp__enterprise_observability_cluster__execute_parameterized_analytics_query";
    appendChatTurn(db, { sessionId, role: "user", content: "Run verification checks and write report.md.", tokensUsed: 14, ts: 1_700_000_005_000 });
    appendChatTurn(db, {
      sessionId,
      role: "assistant",
      content: "Wrote `report.md` and executed deterministic checks. One policy check refused an out-of-root write.",
      tokensUsed: 42,
      toolsUsed: [longTool, "file-write"],
      runId,
      provider: "test",
      model: "demo-model",
      trace: {
        reasoningSteps: [{ iteration: 1, thought: "Running checks and writing report." }],
        toolCalls: [
          { id: "tc-1", name: longTool, status: "done", iteration: 1, durationMs: 85, result: "ok" },
          { id: "tc-2", name: "file-write", status: "failed", iteration: 1, durationMs: 4, error: "outside working root (/etc/hosts)" },
        ],
      },
      ts: 1_700_000_006_000,
    });

    // Store matching run + RunReceiptRecorded event with pass, fail, and refused deterministic checks.
    const agentId = "agent-pathc-worstcase";
    db.prepare(
      `INSERT OR REPLACE INTO cortex_runs (run_id, agent_id, status, started_at, completed_at, iteration_count, tokens_used, cost_usd, cost_complete)
       VALUES (?, ?, 'completed', ?, ?, 2, 42, 0, 1)`,
    ).run(runId, agentId, 1_700_000_005_000, 1_700_000_006_000);

    const receiptPayload = {
      receipt: {
        verdict: "tool-grounded",
        method: "heuristic",
        confidence: 0.72,
        toolsUsed: [longTool],
        toolCallStats: { ok: 1, failed: 1 },
        modelId: "demo-model",
        computedAt: 1_700_000_006_000,
        checkVerdict: "failed",
        policyRefused: true,
        policyRefusalReason: "outside working root (/etc/hosts)",
        checks: [
          {
            id: "check-suite-1",
            strength: "strong",
            claimsCovered: ["report.md"],
            assertions: [
              { name: "file-write", passed: true, detail: "report.md exists (312 B)" },
              { name: "verifyCommand", passed: false, detail: "bun test exited 1" },
            ],
          },
          {
            id: "policy-root",
            label: "policyRefused",
            status: "refused",
            evidence: "outside working root (/etc/hosts)",
          },
        ],
        checkResult: {
          verdict: "failed",
          strength: "strong",
          assertionsRun: 2,
          failedAssertions: ["verifyCommand"],
          uncoveredClaims: ["deploy-status"],
          reason: "1 strong check assertion(s) failed",
        },
        deliverables: [{ spec: "report.md", produced: true }],
      },
      redacted: false,
    };

    db.prepare(
      `INSERT INTO cortex_events (agent_id, run_id, seq, ts, type, payload) VALUES (?, ?, 1, ?, ?, ?)`,
    ).run(agentId, runId, 1_700_000_006_000, RUN_RECEIPT_EVENT, JSON.stringify(receiptPayload));

    return { sessionId };
  } finally {
    db.close();
  }
}

describe("Path C Cortex polish worst-case headless Playwright checks", () => {
  if (!haveChromium && !required) {
    test("skipped: Chromium not installed", () => {
      console.warn("[pathc-worstcase] skipped: Chromium not installed.");
    });
    return;
  }

  test("the built UI is current", () => {
    expect(builtUiProblem()).toBeUndefined();
  });

  test(
    "Dark & Light themes at 1280x720 & 1440x900: 0 console errors, 0 overflow, 0 overlap, 0 leaked traces",
    async () => {
      const tracesBefore = countRealHomeTraces();
      const demoDir = mkdtempSync(join(tmpdir(), "cortex-pathc-worstcase-"));
      mkdirSync(join(demoDir, "cortex"), { recursive: true });
      mkdirSync(join(demoDir, "traces"), { recursive: true });
      writeFileSync(
        join(demoDir, "traces", "run-pathc-worstcase-1.jsonl"),
        `${JSON.stringify({ kind: "run-started", runId: "run-pathc-worstcase-1", ts: 1_700_000_005_000, task: "Run verification checks" })}\n`,
      );
      const dbPath = join(demoDir, "cortex", "cortex.db");
      const { sessionId } = seedWorstCaseDb(dbPath);

      const port = await freePort();
      const oauthPort = await freePort();
      const base = `http://127.0.0.1:${port}`;
      const log = join(demoDir, "server.log");
      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        HOME: demoDir,
        USERPROFILE: demoDir,
        REACTIVE_AGENTS_HOME: demoDir,
        REACTIVE_AGENTS_TRACE_DIR: join(demoDir, "traces"),
        CORTEX_TRACE_DIR: join(demoDir, "traces"),
        XDG_CONFIG_HOME: join(demoDir, ".config"),
        XDG_DATA_HOME: join(demoDir, ".local", "share"),
        DEMO_DIR: demoDir,
        DEMO_PORT: String(port),
        DEMO_OAUTH_PORT: String(oauthPort),
        TZ: "UTC",
      };

      let server: ReturnType<typeof Bun.spawn> | undefined;
      let pwProc: ReturnType<typeof Bun.spawn> | undefined;
      try {
        server = Bun.spawn(["bun", "run", join(cortexRoot, "scripts/docs-screenshots/demo-server.ts")], {
          cwd: cortexRoot,
          env,
          stdout: Bun.file(log),
          stderr: Bun.file(log),
        });
        let up = false;
        for (let i = 0; i < 120 && !up; i++) {
          try {
            up = (await fetch(`${base}/api/health`)).ok;
          } catch {
            up = false;
          }
          if (!up) {
            if (server.exitCode !== null) {
              throw new Error(`demo server exited (${server.exitCode}):\n${tail(log)}`);
            }
            await Bun.sleep(250);
          }
        }
        if (!up) {
          throw new Error(`demo server did not become healthy on ${base}:\n${tail(log)}`);
        }

        const version = (JSON.parse(readFileSync(join(cortexRoot, "package.json"), "utf8")) as { version: string }).version;
        const versionFile = join(cortexRoot, "../../VERSION");
        const lastSeenVersion = existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim() : version;
        await fetch(`${base}/api/preferences`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ seenOnboarding: true, lastSeenVersion }),
        });

        pwProc = Bun.spawn(["bun", "-e", PLAYWRIGHT_CELL_RUNNER], {
          cwd: cortexRoot,
          env: {
            ...(process.env as Record<string, string>),
            PW_BASE: base,
            PW_SESSION_ID: sessionId,
            PW_VIEWPORTS: JSON.stringify(VIEWPORTS),
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [exitCode, stdout, stderr] = await Promise.all([
          pwProc.exited,
          new Response(pwProc.stdout as ReadableStream).text(),
          new Response(pwProc.stderr as ReadableStream).text(),
        ]);
        if (exitCode !== 0) {
          throw new Error(`Playwright runner failed (exit ${exitCode}):\n${stderr.slice(-2000)}\nServer log:\n${tail(log)}`);
        }

        const cells = JSON.parse(stdout) as readonly MeasuredCell[];
        expect(cells).toHaveLength(VIEWPORTS.length * 2);

        for (const geom of cells) {
          expect(geom.consoleErrors).toEqual([]);
          expect(geom.docOverflow).toBe(false);
          expect(geom.bodyOverflow).toBe(false);
          expect(geom.pill).not.toBeNull();
          expect(geom.pill!.height).toBeLessThanOrEqual(30);
          expect(geom.divider).not.toBeNull();
          expect(geom.drawer).not.toBeNull();
          expect(geom.checksPanel).not.toBeNull();
          expect(geom.checksPanel!.scrollWidth).toBeLessThanOrEqual(geom.checksPanel!.clientWidth + 1);
          expect(geom.statuses).toContain("pass");
          expect(geom.statuses).toContain("fail");
          expect(geom.statuses).toContain("refused");

          // Drawer must not overlap composer input
          const eps = 0.5;
          const overlaps =
            geom.drawer !== null &&
            geom.composer !== null &&
            Math.min(geom.drawer.right, geom.composer.right) - Math.max(geom.drawer.left, geom.composer.left) > eps &&
            Math.min(geom.drawer.bottom, geom.composer.bottom) - Math.max(geom.drawer.top, geom.composer.top) > eps;
          expect(overlaps).toBe(false);
        }
      } finally {
        if (pwProc) await stop(pwProc);
        if (server) await stop(server);
        rmSync(demoDir, { recursive: true, force: true });
      }

      expect(countRealHomeTraces()).toBe(tracesBefore);
    },
    180_000,
  );
});
