/**
 * Cortex UI layout-bounds check. Boots a hermetic demo Cortex (`../docs-screenshots/demo-server.ts`, the scripted
 * `test` provider, no keys, `HOME` = a temp dir), seeds it (`./seed.ts`), drives the built UI (`ui/build`) in
 * headless Chromium and asserts GEOMETRY, never pixels, in two populated states at two viewports:
 *
 *   A  toast stack   : three chats wait on an approval while a tool-calling chat is on screen, so the desk shows the
 *                      collapsed "N approvals need you" toast next to the composer.
 *   B  inspector     : the same chat with the Inspector drawer open.
 *
 * Decision rule (fixed before measuring): any violation fails the run. Geometry is compared to a 0.5 CSS px
 * tolerance (sub-pixel layout); nothing else is tolerated and no assertion is skipped to get green.
 *
 *   bun run --cwd apps/cortex test:ui-bounds
 *
 * Needs a built UI (`bun run --cwd apps/cortex build:ui`) and a Chromium (`bunx playwright-core install chromium`).
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { sourcesNewerThanBuild } from "../docs-screenshots/freshness.js";

const here = new URL(".", import.meta.url).pathname;
const cortexRoot = resolve(here, "../..");

/** The viewports every state is measured at. */
export const VIEWPORTS = [
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
] as const;

/** Sub-pixel tolerance (CSS px) for containment and overlap comparisons. */
const EPS = 0.5;
/** Minimum vertical clearance (CSS px) between starter chips and the floating running pill. */
const STARTER_PILL_CLEARANCE_PX = 12;

/** A rectangle in viewport CSS px. */
export interface Rect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** One control the check clicks, with whether `document.elementFromPoint` at its centre lands on it. */
interface ControlProbe {
  readonly name: string;
  readonly selector: string;
  readonly rect: Rect;
  readonly hit: boolean;
}

/** Everything one measurement reads out of the page. */
interface Snapshot {
  readonly vw: number;
  readonly vh: number;
  readonly doc: { readonly scrollWidth: number; readonly clientWidth: number };
  readonly body: { readonly scrollWidth: number; readonly clientWidth: number };
  readonly composerInput: Rect | null;
  readonly send: Rect | null;
  readonly toaster: Rect | null;
  readonly toasts: readonly Rect[];
  readonly drawer: Rect | null;
  readonly strip: { readonly rect: Rect; readonly scrollWidth: number; readonly clientWidth: number } | null;
  readonly tabs: ReadonlyArray<{ readonly name: string; readonly rect: Rect }>;
  readonly starterChips: readonly Rect[];
  readonly floatingPill: Rect | null;
  readonly controls: readonly ControlProbe[];
}

/** Result of a run: how many assertions were evaluated and the failure messages (empty when it passes). */
export interface UiBoundsResult {
  readonly assertions: number;
  readonly failures: readonly string[];
  /** Assertions evaluated, by `viewport / state`. */
  readonly perCell: Readonly<Record<string, number>>;
}

/** playwright-core: the repo's own install when there is one, else the bun cache copy. */
function loadPlaywright(): typeof import("playwright-core") | undefined {
  const req = createRequire(import.meta.url);
  const cache = join(homedir(), ".bun/install/cache/playwright-core");
  const candidates = ["playwright-core", ...(existsSync(cache) ? readdirSync(cache).map((d) => join(cache, d)) : [])];
  for (const c of candidates) {
    try {
      return req(c) as typeof import("playwright-core");
    } catch {
      /* next */
    }
  }
  return undefined;
}

/** True when playwright-core loads and its Chromium binary is on disk (the test skips, or fails in CI, otherwise). */
export function chromiumAvailable(): boolean {
  const pw = loadPlaywright();
  if (!pw) return false;
  try {
    return existsSync(pw.chromium.executablePath());
  } catch {
    return false;
  }
}

/** `undefined` when the built UI is current, else the reason it is not (a clear "run build:ui" message). */
export function builtUiProblem(): string | undefined {
  const newer = sourcesNewerThanBuild(cortexRoot);
  if (newer === undefined) return "no built UI (apps/cortex/ui/build). Run `bun run --cwd apps/cortex build:ui` first.";
  if (newer.length > 0) {
    return `the built UI is older than ${newer.length} source file(s), e.g. ${newer.slice(0, 3).join(", ")}. Run \`bun run --cwd apps/cortex build:ui\` first.`;
  }
  return undefined;
}

/** An ephemeral free TCP port on loopback (never a fixed one, so it cannot collide with the docs screenshots on 4399). */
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

/** Run one Bun child with stdout and stderr in a log file (never an undrained pipe). */
function spawnLogged(args: readonly string[], env: Record<string, string>, log: string): ReturnType<typeof Bun.spawn> {
  return Bun.spawn([...args], { cwd: cortexRoot, env, stdout: Bun.file(log), stderr: Bun.file(log) });
}

const tail = (log: string): string => (existsSync(log) ? readFileSync(log, "utf8").slice(-1500) : "(no log)");

/** Kill a child and wait until it is gone (SIGKILL after 5 s). */
async function stop(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  if (proc.exitCode !== null) return;
  try { proc.kill(); } catch { /* gone */ }
  const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* gone */ } }, 5000);
  await proc.exited;
  clearTimeout(timer);
}

/** Read the geometry the checks need, inside the page. Selectors are the real ones (see the comments at each). */
async function snapshot(page: Page): Promise<Snapshot> {
  return await page.evaluate(() => {
    const r = (el: Element | null): Rect | null => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
    };
    const one = (sel: string): Rect | null => r(document.querySelector(sel));
    const probe = (name: string, selector: string, el: Element): ControlProbe => {
      const b = el.getBoundingClientRect();
      const cx = Math.min(Math.max(b.left + b.width / 2, 0), window.innerWidth - 1);
      const cy = Math.min(Math.max(b.top + b.height / 2, 0), window.innerHeight - 1);
      const top = document.elementFromPoint(cx, cy);
      return { name, selector, rect: { left: b.left, top: b.top, right: b.right, bottom: b.bottom }, hit: top !== null && el.contains(top) };
    };
    const controls: ControlProbe[] = [];
    // Framework Composer hooks (`@reactive-agents/svelte` Composer.svelte): the textarea and the send button.
    for (const [name, sel] of [["composer input", "[data-ra-composer-input]"], ["send button", "[data-ra-send]"]] as const) {
      const el = document.querySelector(sel);
      if (el) controls.push(probe(name, sel, el));
    }
    // Toast buttons and links (Approve / Deny, "Review first", dismiss): the framework Toaster's `.ra-toast`.
    document.querySelectorAll(".ra-toaster .ra-toast button, .ra-toaster .ra-toast a").forEach((el, i) => {
      controls.push(probe(`toast control #${i + 1} (${(el.textContent ?? "").trim() || el.getAttribute("aria-label") || el.tagName.toLowerCase()})`, ".ra-toaster .ra-toast button, .ra-toaster .ra-toast a", el));
    });
    const strip = document.querySelector('[data-testid="inspector-tablist"]');
    const tabs: Array<{ name: string; rect: Rect }> = [];
    strip?.querySelectorAll('[role="tab"]').forEach((el) => {
      const name = el.getAttribute("data-testid") ?? (el.textContent ?? "").trim();
      const rect = r(el);
      if (rect) tabs.push({ name, rect });
      controls.push(probe(`inspector tab ${name}`, '[data-testid="inspector-tablist"] [role="tab"]', el));
    });
    const starterChips: Rect[] = [];
    document.querySelectorAll('[data-testid="chat-empty"] .suggest button').forEach((el, i) => {
      const rect = r(el);
      if (rect) starterChips.push(rect);
      controls.push(probe(`starter chip #${i + 1}`, '[data-testid="chat-empty"] .suggest button', el));
    });
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      doc: { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth },
      body: { scrollWidth: document.body.scrollWidth, clientWidth: document.body.clientWidth },
      composerInput: one("[data-ra-composer-input]"),
      send: one("[data-ra-send]"),
      toaster: one(".ra-toaster"),
      toasts: [...document.querySelectorAll(".ra-toaster .ra-toast")].map((el) => r(el)).filter((x): x is Rect => x !== null),
      drawer: one('[data-testid="chat-trace-drawer"]'),
      strip: strip ? { rect: r(strip) as Rect, scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth } : null,
      tabs,
      starterChips,
      floatingPill: one('[data-testid="floating-running-pill"]'),
      controls,
    };
  });
}

const fmt = (x: Rect | null): string =>
  x === null ? "absent" : `[l ${x.left.toFixed(1)}, t ${x.top.toFixed(1)}, r ${x.right.toFixed(1)}, b ${x.bottom.toFixed(1)}]`;

/** True when two rects overlap by more than the tolerance in both axes. */
const intersects = (a: Rect, b: Rect): boolean =>
  Math.min(a.right, b.right) - Math.max(a.left, b.left) > EPS && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > EPS;

/** Records assertions for one cell (`viewport / state`) and the failures with their evidence. */
class Cell {
  count = 0;
  constructor(readonly label: string, readonly failures: string[]) {}
  check(ok: boolean, selector: string, what: string, evidence: string): void {
    this.count++;
    if (!ok) this.failures.push(`[${this.label}] ${selector}: ${what}; ${evidence}`);
  }
  inViewport(s: Snapshot, selector: string, rect: Rect | null, what = "inside the viewport"): void {
    if (rect === null) {
      this.check(false, selector, what, "element absent");
      return;
    }
    const ok = rect.left >= -EPS && rect.top >= -EPS && rect.right <= s.vw + EPS && rect.bottom <= s.vh + EPS;
    this.check(ok, selector, what, `rect ${fmt(rect)}, viewport ${s.vw}x${s.vh}`);
  }
  noOverlap(aSel: string, a: Rect | null, bSel: string, b: Rect | null): void {
    if (a === null || b === null) {
      this.check(false, `${aSel} vs ${bSel}`, "both present to compare", `${aSel} ${fmt(a)}, ${bSel} ${fmt(b)}`);
      return;
    }
    this.check(!intersects(a, b), `${aSel} vs ${bSel}`, "must not intersect", `${aSel} ${fmt(a)}, ${bSel} ${fmt(b)}`);
  }
}

/** Assertions every state shares: no horizontal page overflow, composer and its controls reachable. */
function commonChecks(c: Cell, s: Snapshot): void {
  c.check(s.doc.scrollWidth <= s.doc.clientWidth, "html", "no horizontal document overflow", `scrollWidth ${s.doc.scrollWidth} > clientWidth ${s.doc.clientWidth}`);
  c.check(s.body.scrollWidth <= s.body.clientWidth, "body", "no horizontal body overflow", `scrollWidth ${s.body.scrollWidth} > clientWidth ${s.body.clientWidth}`);
  c.inViewport(s, "[data-ra-composer-input]", s.composerInput);
  c.inViewport(s, "[data-ra-send]", s.send);
  for (const k of s.controls) {
    c.inViewport(s, k.selector, k.rect, `${k.name} inside the viewport`);
    c.check(k.hit, k.selector, `${k.name} hit-testable (elementFromPoint at its centre reaches it)`, `rect ${fmt(k.rect)}`);
  }
}

/** State A: the toast stack sits next to the composer. */
function toastChecks(c: Cell, s: Snapshot): void {
  commonChecks(c, s);
  c.check(s.toasts.length >= 1, ".ra-toaster .ra-toast", "at least one toast shown (the seed has 3 pending approvals)", `found ${s.toasts.length}`);
  c.inViewport(s, ".ra-toaster", s.toaster, "toast stack inside the viewport");
  s.toasts.forEach((t, i) => {
    c.inViewport(s, `.ra-toast #${i + 1}`, t, "toast inside the viewport");
    c.noOverlap(`.ra-toast #${i + 1}`, t, "[data-ra-composer-input]", s.composerInput);
    c.noOverlap(`.ra-toast #${i + 1}`, t, "[data-ra-send]", s.send);
  });
}

/** State B: the Inspector is open, its tab strip fits, and it clears the composer and the toast. */
function inspectorChecks(c: Cell, s: Snapshot): void {
  commonChecks(c, s);
  c.inViewport(s, '[data-testid="chat-trace-drawer"]', s.drawer, "Inspector drawer inside the viewport");
  c.noOverlap('[data-testid="chat-trace-drawer"]', s.drawer, "[data-ra-composer-input]", s.composerInput);
  c.noOverlap('[data-testid="chat-trace-drawer"]', s.drawer, "[data-ra-send]", s.send);
  s.toasts.forEach((t, i) => {
    c.noOverlap('[data-testid="chat-trace-drawer"]', s.drawer, `.ra-toast #${i + 1}`, t);
    c.noOverlap(`.ra-toast #${i + 1}`, t, "[data-ra-composer-input]", s.composerInput);
    c.noOverlap(`.ra-toast #${i + 1}`, t, "[data-ra-send]", s.send);
    c.inViewport(s, `.ra-toast #${i + 1}`, t, "toast inside the viewport");
  });
  const strip = s.strip;
  if (strip === null) {
    c.check(false, '[data-testid="inspector-tablist"]', "Inspector tab strip present", "element absent");
    return;
  }
  c.check(strip.scrollWidth <= strip.clientWidth, '[data-testid="inspector-tablist"]', "tab strip does not overflow horizontally", `scrollWidth ${strip.scrollWidth} > clientWidth ${strip.clientWidth}, strip ${fmt(strip.rect)}`);
  c.inViewport(s, '[data-testid="inspector-tablist"]', strip.rect, "tab strip inside the viewport");
  c.check(s.tabs.length >= 5, '[data-testid="inspector-tablist"] [role="tab"]', "the tab strip holds the Inspector tabs", `found ${s.tabs.length}`);
  for (const t of s.tabs) {
    const inside = t.rect.left >= strip.rect.left - EPS && t.rect.right <= strip.rect.right + EPS && t.rect.top >= strip.rect.top - EPS && t.rect.bottom <= strip.rect.bottom + EPS;
    c.check(inside, `[data-testid="${t.name}"]`, "tab inside the tab strip (not clipped)", `tab ${fmt(t.rect)}, strip ${fmt(strip.rect)}`);
    c.inViewport(s, `[data-testid="${t.name}"]`, t.rect, "tab inside the viewport");
  }
}

/** State C: empty chat with Inspector open; all 3 starter chips clear floating-running-pill by >= 12px. */
function emptyChatInspectorChecks(c: Cell, s: Snapshot): void {
  commonChecks(c, s);
  c.inViewport(s, '[data-testid="chat-trace-drawer"]', s.drawer, "Inspector drawer inside the viewport");
  c.check(s.starterChips.length === 3, '[data-testid="chat-empty"] .suggest button', "all 3 starter chips rendered", `found ${s.starterChips.length}`);
  c.inViewport(s, '[data-testid="floating-running-pill"]', s.floatingPill, "floating running pill inside the viewport");
  if (s.floatingPill !== null) {
    s.starterChips.forEach((chip, i) => {
      const clearance = s.floatingPill!.top - chip.bottom;
      c.check(
        chip.bottom + STARTER_PILL_CLEARANCE_PX <= s.floatingPill!.top + EPS,
        `starter chip #${i + 1} vs [data-testid="floating-running-pill"]`,
        `must clear floating-running-pill by >= ${STARTER_PILL_CLEARANCE_PX}px`,
        `chip ${fmt(chip)}, pill ${fmt(s.floatingPill)}, clearance ${clearance.toFixed(1)}px`,
      );
    });
  }
}

/** One browser context at `viewport`: load the chat, measure state A, open the Inspector, measure state B, then empty chat state C. */
async function measureViewport(
  browser: Browser,
  base: string,
  sessionId: string,
  emptySessionId: string,
  viewport: (typeof VIEWPORTS)[number],
  failures: string[],
  perCell: Record<string, number>,
): Promise<number> {
  const ctx: BrowserContext = await browser.newContext({ viewport, reducedMotion: "reduce", locale: "en-US", timezoneId: "UTC" });
  let total = 0;
  try {
    const page = await ctx.newPage();
    const vp = `${viewport.width}x${viewport.height}`;
    await page.goto(`${base}/chat?session=${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-ra-composer-input]").waitFor({ timeout: 30_000 });
    // The collapsed multi-approval toast arrives after the desk fetches pending approvals; the toast anchor is
    // re-measured on a 400 ms timer, so wait past one cycle before reading geometry.
    await page.locator(".ra-toaster .ra-toast").first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(1000);
    const a = new Cell(`${vp} / A toast-stack`, failures);
    toastChecks(a, await snapshot(page));
    perCell[a.label] = a.count;
    total += a.count;

    const toggle = page.locator('[data-tour="inspector-toggle"]');
    if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
    await page.locator('[data-testid="inspector-tablist"]').waitFor({ timeout: 30_000 });
    await page.waitForTimeout(1000);
    const b = new Cell(`${vp} / B inspector-open`, failures);
    inspectorChecks(b, await snapshot(page));
    perCell[b.label] = b.count;
    total += b.count;

    await page.route("**/api/processes", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          processes: [
            {
              id: "proc-bounds-1",
              label: "dev server",
              command: "bun run dev",
              isDaemon: true,
              status: "running",
              startedAt: Date.now() - 5_000,
              durationMs: 5_000,
              lastLine: "listening",
              tail: "listening",
              truncated: false,
              canStop: true,
            },
          ],
        }),
      });
    });
    await page.goto(`${base}/chat?session=${encodeURIComponent(emptySessionId)}`, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="chat-empty"] .suggest button').first().waitFor({ timeout: 30_000 });
    await page.locator('[data-testid="floating-running-pill"]').waitFor({ timeout: 30_000 });
    const toggleEmpty = page.locator('[data-tour="inspector-toggle"]');
    if ((await toggleEmpty.getAttribute("aria-pressed")) !== "true") await toggleEmpty.click();
    await page.locator('[data-testid="chat-trace-drawer"]').waitFor({ timeout: 30_000 });
    await page.waitForTimeout(600);
    const c = new Cell(`${vp} / C empty-chat-inspector`, failures);
    emptyChatInspectorChecks(c, await snapshot(page));
    perCell[c.label] = c.count;
    total += c.count;
    await page.unroute("**/api/processes");
  } finally {
    await ctx.close().catch(() => undefined);
  }
  return total;
}

/**
 * Boot the demo Cortex, run every state at every viewport and tear everything down (browser, server, temp dir).
 * Throws on infrastructure problems (no build, no Chromium, server did not start); returns assertion failures.
 */
export async function runUiBoundsCheck(): Promise<UiBoundsResult> {
  const problem = builtUiProblem();
  if (problem) throw new Error(problem);
  const pw = loadPlaywright();
  if (!pw) throw new Error("playwright-core not found. Run `bun install` (it is a devDependency of apps/cortex).");

  const demoDir = mkdtempSync(join(tmpdir(), "cortex-ui-bounds-"));
  mkdirSync(demoDir, { recursive: true });
  const port = await freePort();
  const oauthPort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const log = join(demoDir, "server.log");
  // HOME is the demo dir AT SPAWN (Bun reads it for os.homedir() once): the demo never touches the real ~/.reactive-agents.
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: demoDir,
    USERPROFILE: demoDir,
    REACTIVE_AGENTS_HOME: demoDir,
    REACTIVE_AGENTS_TRACE_DIR: join(demoDir, "traces"),
    XDG_CONFIG_HOME: join(demoDir, ".config"),
    XDG_DATA_HOME: join(demoDir, ".local", "share"),
    DEMO_DIR: demoDir,
    DEMO_PORT: String(port),
    DEMO_OAUTH_PORT: String(oauthPort),
    CORTEX_TRACE_DIR: join(demoDir, "traces"),
    TZ: "UTC",
  };

  let server: ReturnType<typeof Bun.spawn> | undefined;
  let browser: Browser | undefined;
  try {
    const seed = Bun.spawn(["bun", "run", join(here, "seed.ts")], { cwd: cortexRoot, env, stdout: "pipe", stderr: "pipe" });
    const [code, err, out] = await Promise.all([seed.exited, new Response(seed.stderr).text(), new Response(seed.stdout).text()]);
    if (code !== 0) throw new Error(`seed failed (exit ${code}):\n${err.slice(-1500)}`);
    const parsed: unknown = JSON.parse(out.slice(out.lastIndexOf("\n{") + 1 || out.indexOf("{")));
    const sessionId = typeof parsed === "object" && parsed !== null && "finished" in parsed ? String((parsed as { finished: unknown }).finished) : "";
    if (!sessionId) throw new Error(`seed printed no "finished" session id:\n${out.slice(-500)}`);

    server = spawnLogged(["bun", "run", join(cortexRoot, "scripts/docs-screenshots/demo-server.ts")], env, log);
    let up = false;
    for (let i = 0; i < 120 && !up; i++) {
      try { up = (await fetch(`${base}/api/health`)).ok; } catch { up = false; }
      if (!up) {
        if (server.exitCode !== null) throw new Error(`demo server exited (${server.exitCode}):\n${tail(log)}`);
        await Bun.sleep(250);
      }
    }
    if (!up) throw new Error(`demo server did not become healthy on ${base}:\n${tail(log)}`);
    // Suppress first-run onboarding and What's New so no modal covers the desk.
    const version = (JSON.parse(readFileSync(join(cortexRoot, "package.json"), "utf8")) as { version: string }).version;
    const versionFile = join(cortexRoot, "../../VERSION");
    const lastSeenVersion = existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim() : version;
    const pref = await fetch(`${base}/api/preferences`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seenOnboarding: true, lastSeenVersion }),
    });
    if (!pref.ok) throw new Error(`failed to suppress first-run modals (${pref.status})`);

    const emptyRes = await fetch(`${base}/api/chat/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Empty bounds check", provider: "test", model: "demo-model" }),
    });
    if (!emptyRes.ok) throw new Error(`failed to create empty chat session (${emptyRes.status})`);
    const emptyBody = (await emptyRes.json()) as { sessionId?: unknown; id?: unknown };
    const emptySessionId = String(emptyBody.sessionId ?? emptyBody.id ?? "");
    if (!emptySessionId) throw new Error("empty chat session creation returned no sessionId");

    browser = await pw.chromium.launch({ headless: true });
    const failures: string[] = [];
    const perCell: Record<string, number> = {};
    let assertions = 0;
    for (const viewport of VIEWPORTS) assertions += await measureViewport(browser, base, sessionId, emptySessionId, viewport, failures, perCell);
    return { assertions, failures, perCell };
  } finally {
    await browser?.close().catch(() => undefined);
    if (server) await stop(server);
    rmSync(demoDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const result = await runUiBoundsCheck();
  for (const [cell, n] of Object.entries(result.perCell)) console.log(`${cell}: ${n} assertions`);
  if (result.failures.length > 0) {
    console.error(`${result.failures.length} bounds violation(s):\n  ${result.failures.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`ui-bounds: ${result.assertions} assertions, 0 violations`);
}
