import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { markdownToHtml } from "satteri";
import { sourceToAgentMarkdown } from "../src/agent-docs/page-markdown";
import { DIAGRAMS, diagramMarkdown, diagramsPlugin, renderDiagram } from "../src/components/diagrams/index";
import { LAYERS } from "../src/components/diagrams/architecture";
import { POLICIES, SOURCES } from "../src/components/diagrams/gateway-flow";
import { INNER_CAPABILITIES, LOOP_STEPS } from "../src/components/diagrams/kernel-loop";
import { STRATEGY_ROWS } from "../src/components/diagrams/strategy-choice";
import { TERMINAL_EVENTS } from "../src/components/diagrams/streaming";
import { A2A_STEPS } from "../src/components/diagrams/a2a-flow";
import { CONTROLLER_DECISIONS, ENTROPY_SOURCES } from "../src/components/diagrams/rc-control-flow";
import { HOOK_TIMINGS, ITERATION_PHASES, OPTIONAL_PHASES, PHASE_PURPOSE, PHASES } from "../src/components/diagrams/lifecycle";
import type { SvgArt } from "../src/components/diagrams/svg";
import { textFormToMarkdown } from "../src/components/diagrams/text";
import { DOCS_MAP_GROUPS } from "../src/data/docs-map";
import facts from "../src/data/framework-facts.json";
import { GROUP_ICONS } from "../src/data/group-icons";

/**
 * The docs diagrams (src/components/diagrams/) and the sidebar group icons.
 *
 * Three kinds of check:
 *   - truth: every claim a diagram draws is read back from the code it names
 *     (lifecycle phases, package dependencies, kernel operation order, gateway
 *     policy priorities), so the picture fails here when the code moves;
 *   - shape: both drawings of each diagram are accessible SVG, labels are
 *     estimated to fit their boxes and the viewBox, no type is set under
 *     13 px and the two text inks clear 4.5:1 on every fill in both themes;
 *   - agents: the markdown twin carries the text form, never the SVG.
 * The fit check is an estimate from character counts, not a browser
 * measurement; it catches a label that clearly outgrew its box.
 */

const DOCS = resolve(import.meta.dir, "..");
const REPO = resolve(DOCS, "../..");
const read = (p: string): string => readFileSync(resolve(REPO, p), "utf8");
const CONTENT = resolve(DOCS, "src/content/docs");

const unescape = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const plain = (s: string): string => unescape(s.replace(/<[^>]+>/g, ""));

/** Advance per character (viewBox units) for the classes on a text element. */
const advance = (cls: string): number => {
  const size = /\bdg-t\b/.test(cls) ? 14 : 13;
  if (/\bdg-mono\b/.test(cls)) return size * 0.602;
  return /\bdg-t\b/.test(cls) ? size * 0.545 : size * 0.5;
};

interface TextRun {
  readonly x: number;
  readonly anchor: string;
  readonly width: number;
  readonly content: string;
}

function textRuns(svg: string): TextRun[] {
  return [...svg.matchAll(/<text class="([^"]*)" x="([\d.]+)" y="[\d.]+"(?: text-anchor="(\w+)")?>(.*?)<\/text>/g)].map((m) => {
    const cls = m[1] ?? "";
    const inner = m[4] ?? "";
    const tspan = /^(.*?)<tspan class="([^"]*)" dx="(\d+)">(.*?)<\/tspan>$/.exec(inner);
    const width = tspan
      ? plain(tspan[1] ?? "").length * advance(cls) + Number(tspan[3]) + plain(tspan[4] ?? "").length * advance(tspan[2] ?? "")
      : plain(inner).length * advance(cls);
    return { x: Number(m[2]), anchor: m[3] ?? "start", width, content: plain(inner) };
  });
}

const span = (t: TextRun): [number, number] =>
  t.anchor === "middle" ? [t.x - t.width / 2, t.x + t.width / 2] : t.anchor === "end" ? [t.x - t.width, t.x] : [t.x, t.x + t.width];

const NODE_RE = /<g class="dg-node[^"]*"[^>]*><rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)" height="[\d.]+"[^>]*\/>((?:<text.*?<\/text>)*)<\/g>/g;

/** Labels estimated to leave their box (node text) or the drawing (free text). */
function overflows(art: SvgArt): string[] {
  const bad: string[] = [];
  for (const m of art.body.matchAll(NODE_RE)) {
    const left = Number(m[1]);
    const right = left + Number(m[2]);
    for (const t of textRuns(m[3] ?? "")) {
      const [a, b] = span(t);
      if (a < left + 4 || b > right - 4) bad.push(`"${t.content}" in a box ${left}..${right} spans ${a.toFixed(0)}..${b.toFixed(0)}`);
    }
  }
  for (const t of textRuns(art.body.replace(NODE_RE, ""))) {
    const [a, b] = span(t);
    if (a < 2 || b > art.w - 2) bad.push(`"${t.content}" spans ${a.toFixed(0)}..${b.toFixed(0)} of ${art.w}`);
  }
  return bad;
}

describe("diagrams: shape and accessibility", () => {
  for (const def of DIAGRAMS) {
    it(`${def.name}: one figure, two accessible drawings, caption and text version`, () => {
      const html = renderDiagram(def.name);
      expect(html.startsWith(`<figure class="ra-dg not-content" data-ra-dg="${def.name}"`)).toBe(true);
      const svgs = html.match(/<svg [^>]*>/g) ?? [];
      expect(svgs.length).toBe(2);
      for (const variant of ["wide", "narrow"]) {
        const id = `ra-dg-${def.name}-${variant}`;
        expect(html).toContain(`role="img" aria-labelledby="${id}-t ${id}-d"`);
        expect(html).toContain(`<title id="${id}-t">`);
        expect(html).toContain(`<desc id="${id}-d">`);
      }
      // focusable only when focus does something (the step highlight)
      expect(html.includes('tabindex="0"')).toBe(def.motion);
      expect(html.includes("data-ra-dg-motion")).toBe(def.motion);
      expect(html.includes("dg-step")).toBe(def.motion);
      expect(html).toContain('<figcaption class="ra-dg-caption">');
      expect(html).toContain('<details class="ra-dg-text"><summary>Text version</summary>');
      // self-contained and themed from CSS: no script, no inline colour, no inline type size
      expect(html).not.toMatch(/<script|<style|<foreignObject|<image/);
      expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b(?![^<]*<\/text>)/);
      expect(html).not.toMatch(/font-size|fill="(?!none)/);
      // every id is unique in the figure
      const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it(`${def.name}: labels fit their boxes and the drawing, in both layouts`, () => {
      expect(overflows(def.wide())).toEqual([]);
      expect(overflows(def.narrow())).toEqual([]);
    });

    it(`${def.name}: text stays at 12 px or more at 390 px and at the wide breakpoint`, () => {
      // Figure inner width = content width - 2 px border - 16 px padding (diagrams.css).
      const innerAt390 = 350 - 2 - 16;
      const narrow = def.narrow();
      expect(13 * Math.min(1, innerAt390 / narrow.w)).toBeGreaterThanOrEqual(12);
      // The wide drawing shows from a 760 px container up.
      const wide = def.wide();
      expect(13 * Math.min(1, (760 - 2 - 16) / wide.w)).toBeGreaterThanOrEqual(12);
    });
  }

  it("diagrams.css sets no type under 13 px and keeps the motion behind hover, focus and reduced-motion", () => {
    const css = read("apps/docs/src/styles/diagrams.css");
    const svgRules = css.slice(0, css.indexOf("/* Caption and text version. */"));
    const sizes = [...svgRules.matchAll(/font-size:\s*(\d+)px/g)].map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(0);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(13);
    expect(css).toContain("@container (min-width: 760px)");
    const animated = css.match(/[^{}]*\{[^{}]*animation:[^{}]*\}/g) ?? [];
    expect(animated.length).toBe(1);
    expect(animated[0]).toContain(":hover");
    expect(animated[0]).toContain(":focus-visible");
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{\s*\.ra-dg\[data-ra-dg-motion\]/);
    expect(css).not.toContain("infinite");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(read("apps/docs/astro.config.mjs")).toContain("./src/styles/diagrams.css");
  });

  it("both text inks clear 4.5:1 on every fill a label sits on, in both themes", () => {
    const css = read("apps/docs/src/styles/custom.css");
    const dark = css.slice(css.indexOf(":root {"), css.indexOf("[data-theme='light'] {"));
    const light = css.slice(css.indexOf("[data-theme='light'] {"));
    const token = (block: string, name: string): string => {
      const m = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(block);
      if (!m) throw new Error(`token --${name} not found`);
      return m[1]!;
    };
    const luminance = (hex: string): number => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const c = parseInt(hex.slice(i, i + 2), 16) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contrast = (a: string, b: string): number => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi! + 0.05) / (lo! + 0.05);
    };
    for (const block of [dark, light]) {
      // --dg-ink, --dg-ink-2 against --dg-page, --dg-surface, --dg-accent-fill
      for (const ink of ["sl-color-white", "sl-color-gray-2"]) {
        for (const fill of ["sl-color-black", "sl-color-gray-6", "sl-color-accent-low"]) {
          expect(contrast(token(block, ink), token(block, fill))).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});

describe("diagrams: every claim is read back from the code", () => {
  it("lifecycle: phases, their count and order come from the generated facts", () => {
    expect([...PHASES]).toEqual(facts.phases);
    expect(Object.keys(PHASE_PURPOSE).sort()).toEqual([...facts.phases].sort());
    const types = read("packages/runtime/src/types.ts");
    const literal = types.slice(types.indexOf("export const LifecyclePhase = Schema.Literal("), types.indexOf("export type LifecyclePhase"));
    expect([...literal.matchAll(/^\s*"([a-z-]+)",/gm)].map((m) => m[1])).toEqual([...PHASES]);
    for (const art of [renderDiagram("lifecycle")]) for (const id of PHASES) expect(art.split(`>${id}</text>`).length).toBe(3);
  });

  it("lifecycle: the per-iteration phases, the hook timings and the optional phases match the runtime", () => {
    const hooks = read("packages/runtime/src/lifecycle-hook-types.ts");
    expect(hooks).toContain(`export type KernelTurnPhase = ${ITERATION_PHASES.map((p) => `"${p}"`).join(" | ")};`);
    const types = read("packages/runtime/src/types.ts");
    const timing = types.slice(types.indexOf("export const HookTiming = Schema.Literal("), types.indexOf("export type HookTiming"));
    expect([...timing.matchAll(/^\s*"([a-z-]+)",/gm)].map((m) => m[1])).toEqual([...HOOK_TIMINGS]);
    const dir = resolve(REPO, "packages/runtime/src/engine/phases");
    const gated = readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && !f.includes(".test.") && /^\s*skip:/m.test(readFileSync(resolve(dir, f), "utf8")))
      .map((f) => f.replace(/\.ts$/, ""));
    expect(gated.sort()).toEqual(Object.keys(OPTIONAL_PHASES).sort());
  });

  it("architecture: every package exists and depends only on its own layer or a lower one", () => {
    const rank = new Map(LAYERS.flatMap((l) => l.packages.map((p) => [p, l.rank] as const)));
    const depsOf = (pkg: string): string[] => {
      const file = resolve(REPO, "packages", pkg, "package.json");
      expect(existsSync(file)).toBe(true);
      const json = JSON.parse(readFileSync(file, "utf8")) as { dependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
      return Object.keys({ ...json.dependencies, ...json.peerDependencies }).map((d) => d.replace("@reactive-agents/", ""));
    };
    const upward: string[] = [];
    for (const [pkg, r] of rank) {
      for (const dep of depsOf(pkg)) {
        const depRank = rank.get(dep);
        if (depRank !== undefined && depRank > r) upward.push(`${pkg} (layer ${r}) depends on ${dep} (layer ${depRank})`);
      }
      if (pkg !== "core" && pkg !== "runtime-shim") expect(depsOf(pkg)).toContain("core");
    }
    expect(upward).toEqual([]);
    expect(depsOf("llm-provider")).toContain("memory");
    expect(depsOf("memory")).not.toContain("llm-provider");
    // drawn names are real, public packages
    const known = new Map(facts.packages.map((p) => [p.dir, p.private]));
    for (const pkg of rank.keys()) expect(known.get(pkg)).toBe(false);
    const html = renderDiagram("architecture");
    for (const pkg of rank.keys()) expect(html.split(`>${pkg}</text>`).length).toBe(3);
  });

  it("kernel loop: the steps are kernel capabilities, in the order the operation list runs them", () => {
    const caps = readdirSync(resolve(REPO, "packages/reasoning/src/kernel/capabilities"), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    expect([...LOOP_STEPS.map((s) => s.id), ...INNER_CAPABILITIES].sort()).toEqual(caps.sort());
    const ops = read("packages/reasoning/src/kernel/loop/turn-operations.ts");
    const list = ops.slice(ops.indexOf("export const KERNEL_TURN_OPERATIONS = ["));
    // operation -> the capability it belongs to (see the header of kernel-loop.ts)
    const order = [
      ["recall", "recall"],
      ["think", "reason"],
      ["reactive-observer", "reflect"],
      ["oracle-gate", "decide"],
      ["learn-write", "learn"],
    ] as const;
    const at = order.map(([op]) => list.indexOf(`name: "${op}"`));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const drawn = LOOP_STEPS.map((s) => s.id);
    expect(order.map(([, cap]) => cap)).toEqual(drawn.filter((id) => id !== "act"));
    // the kernel step is think, then act
    expect(read("packages/reasoning/src/kernel/loop/react-kernel.ts")).toContain("options?.phases ?? [handleThinking, handleActing]");
    expect(drawn.indexOf("act")).toBe(drawn.indexOf("reason") + 1);
    // a pass ends only through the exit gate
    expect(ops).toContain("THE RUN ENDS ONLY THROUGH THE EXIT GATE");
  });

  it("gateway: sources have an emitter and policy priorities match the policies", () => {
    for (const [priority, name] of POLICIES) {
      expect(read(`packages/gateway/src/policies/${name.replace(/ /g, "-")}.ts`)).toMatch(new RegExp(`priority: ${priority},`));
    }
    expect([...POLICIES].map(([p]) => p)).toEqual([...POLICIES].map(([p]) => p).sort((a, b) => a - b));
    const scheduler = read("packages/gateway/src/services/scheduler-service.ts");
    expect(scheduler).toContain('source: "heartbeat"');
    expect(scheduler).toContain('source: "cron"');
    expect(read("packages/gateway/src/adapters/generic-adapter.ts")).toContain('source: "webhook"');
    expect(read("packages/channels/src/services/channel-service.ts")).toContain('source: "channel"');
    expect(SOURCES.length).toBe(4);
    expect(read("packages/gateway/src/services/policy-engine.ts")).toContain("First non-null decision wins. Default: execute.");
  });
});

describe("diagrams: claims of the flow diagrams are read back from the code", () => {
  it("strategy choice: every strategy and option it names exists", () => {
    const registry = read("packages/reasoning/src/services/strategy-registry.ts");
    const named = STRATEGY_ROWS.flatMap((r) => [...r.option.matchAll(/defaultStrategy: "([a-z-]+)"/g)].map((m) => m[1]!));
    expect(named.sort()).toEqual(["adaptive", "blueprint", "plan-execute-reflect", "reflexion", "tree-of-thought"]);
    for (const name of [...named, "reactive"]) expect(registry).toContain(`["${name}", `);
    expect(read("packages/runtime/src/reasoning-options-schema.ts")).toContain("enableStrategySwitching: Schema.optional(Schema.Boolean)");
    expect(read("packages/runtime/src/chat/engine.ts")).toContain("Direct-path reply budget");
    // the default row is the one the builder falls back to with a bare `.withReasoning()`
    expect(STRATEGY_ROWS.filter((r) => r.isDefault).map((r) => r.use)).toEqual(["ReAct"]);
  });

  it("streaming: the queue, the stream-owned producer fork, the sink events and the terminal events exist", () => {
    const src = read("packages/runtime/src/engine/execute-stream.ts");
    for (const needle of ["Queue.unbounded<AgentStreamEvent>()", "EStream.unwrapScoped", "Effect.forkScoped", "EStream.unfoldEffect", '_tag: "TextDelta"', '_tag: "ToolCallStarted"', '_tag: "IterationProgress"', '_tag: "PhaseStarted"'])
      expect(src).toContain(needle);
    for (const e of TERMINAL_EVENTS) expect(src).toContain(`event._tag === "${e}"`);
    expect(read("packages/runtime/src/agent/stream-pump.ts")).toContain("AsyncGenerator<AgentStreamEvent>");
  });

  it("a2a: the three calls the flow draws are served and sent", () => {
    const server = read("packages/a2a/src/server/http-server.ts");
    const client = read("packages/a2a/src/client/a2a-client.ts");
    expect(server).toContain("/.well-known/agent.json");
    expect(read("packages/a2a/src/client/discovery.ts")).toContain("/.well-known/agent.json");
    for (const method of ["message/send", "tasks/get"]) {
      expect(server).toContain(`"${method}":`);
      expect(client).toContain(`"${method}"`);
    }
    expect(A2A_STEPS.map((s) => s.request)).toEqual(["GET /.well-known/agent.json", "POST message/send (JSON-RPC)", "POST tasks/get (JSON-RPC)"]);
    const types = read("packages/a2a/src/types.ts");
    expect(types).toContain("export const A2ATaskSchema = Schema.Struct({\n  id: Schema.String,");
    expect(types).toContain("status: A2ATaskStatusSchema,");
  });

  it("reactive intelligence: five entropy sources, three controller decisions, calibration written back", () => {
    const sensorDir = resolve(REPO, "packages/reactive-intelligence/src/sensor");
    const sources = readdirSync(sensorDir).filter((f) => /^(token|structural|semantic|behavioral)-entropy\.ts$|^context-pressure\.ts$/.test(f));
    expect(sources.length).toBe(ENTROPY_SOURCES.length);
    const all = read("packages/reactive-intelligence/src/types.ts");
    // `ControllerDecision` only: the `ControllerNotice` after it is not an intervention
    const types = all.slice(all.indexOf("export type ControllerDecision ="), all.indexOf("export type ControllerNotice"));
    for (const d of CONTROLLER_DECISIONS) expect(types).toContain(`readonly decision: "${d}"`);
    expect(types.match(/readonly decision: "[a-z-]+"/g)?.length).toBe(CONTROLLER_DECISIONS.length);
    expect(read("packages/reasoning/src/kernel/capabilities/reflect/reactive-observer.ts")).toContain("entropyHistory");
    expect(read("packages/reactive-intelligence/src/sensor/entropy-sensor-service.ts")).toContain("getCalibration:");
    expect(read("packages/reactive-intelligence/src/learning/learning-engine.ts")).toContain("calibrationStore.save(calibration)");
    expect(read("packages/reactive-intelligence/src/sensor/calibration-update-subscriber.ts")).toContain("CalibrationDrift");
    expect(read("packages/reasoning/src/kernel/capabilities/decide/arbitration-types.ts")).toContain('"controller-early-stop"');
  });

  it("durable approval: the status and the three facade methods exist", () => {
    expect(read("packages/runtime/src/engine/execute-stream.ts")).toContain('status: "awaiting-approval"');
    const facade = read("packages/runtime/src/agent/durable-facade.ts");
    for (const m of ["approveRun(runId: string", "denyRun(runId: string, reason: string", "listPendingApprovals()"]) expect(facade).toContain(m);
  });

  it("cortex connection: the routes, the services and the builder option exist", () => {
    const server = read("apps/cortex/server/index.ts");
    expect(server).toContain('.ws("/ws/ingest"');
    expect(server).toContain('.ws("/ws/live/:agentId"');
    expect(read("apps/cortex/server/api/runs.ts")).toContain('prefix: "/api/runs"');
    const ingest = read("apps/cortex/server/services/ingest-service.ts");
    expect(ingest).toContain("insertEvent(db,");
    expect(ingest).toContain("bridge.broadcast(");
    expect(read("apps/cortex/server/services/event-bridge.ts")).toContain("class CortexEventBridge");
    expect(read("packages/runtime/src/builder.ts")).toContain("withCortex(url?: string)");
    expect(read("packages/runtime/src/cortex-reporter.ts")).toContain("/ws/ingest");
    expect(read("apps/cortex/server/runtime.ts") + read("apps/cortex/server/index.ts") + read("apps/cortex/server/services/runner-service.ts")).toContain("4321");
  });
});

describe("diagrams: pages and markdown twins", () => {
  const pages = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? pages(resolve(dir, e.name)) : /\.mdx?$/.test(e.name) ? [resolve(dir, e.name)] : []));
  const uses = pages(CONTENT).flatMap((file) => {
    const src = readFileSync(file, "utf8");
    const names = [...src.matchAll(/<Diagram name="([\w-]+)" \/>|^<div data-ra-diagram="([\w-]+)"><\/div>$/gm)].map((m) => m[1] ?? m[2] ?? "");
    return names.map((name) => ({ file, name, mdx: file.endsWith(".mdx"), src }));
  });

  it("every diagram is placed on a page, with the spelling its file type takes", () => {
    expect([...new Set(uses.map((u) => u.name))].sort()).toEqual(DIAGRAMS.map((d) => d.name).sort());
    for (const u of uses) {
      const component = u.src.includes(`<Diagram name="${u.name}" />`);
      expect({ file: u.file, component }).toEqual({ file: u.file, component: u.mdx });
      if (u.mdx) {
        // `src/content/docs/<dir>/.../page.mdx` reaches `src/components` with one `../` per folder below `src`.
        const depth = relative(CONTENT, dirname(u.file)).split("/").length + 2;
        expect(u.src).toContain(`import Diagram from '${"../".repeat(depth)}components/diagrams/Diagram.astro';`);
      }
    }
  });

  it("a .md placeholder is replaced by the figure at build time", async () => {
    const { html } = await markdownToHtml('Before.\n\n<div data-ra-diagram="lifecycle"></div>\n\nAfter.\n', { hastPlugins: [diagramsPlugin] });
    expect(html).toContain('<figure class="ra-dg not-content" data-ra-dg="lifecycle"');
    expect(html).not.toContain("data-ra-diagram");
    expect(html).toContain("<p>After.</p>");
  });

  // A CSS rule beats an SVG presentation attribute, and `.dg-line` sets a
  // stroke, so the loop gradient has to be an inline style to show at all.
  it("the loop gradient is set as an inline style on every loop connector", () => {
    for (const def of DIAGRAMS) {
      const html = renderDiagram(def.name);
      const loops = html.match(/<path class="dg-line dg-loop[^>]*>/g) ?? [];
      for (const path of loops) {
        expect(path).toMatch(/style="stroke:url\(#[\w-]+-grad\)"/);
        expect(path).not.toMatch(/\sstroke="/);
      }
    }
    expect(renderDiagram("kernel-loop")).toContain("dg-loop");
  });

  // The Astro build of a `.md` page parses written HTML into elements, so the
  // placeholder reaches the plugin as a `div` element and not as a raw node.
  // (Found in the first real build: the raw-only plugin left all three `.md`
  // placeholders undrawn while this file's tests passed.)
  it("a .md placeholder parsed into an element (rawHtml) is replaced too", async () => {
    const { html } = await markdownToHtml('Before.\n\n<div data-ra-diagram="kernel-loop"></div>\n\nAfter.\n', {
      hastPlugins: [diagramsPlugin],
      features: { rawHtml: true },
    });
    expect(html).toContain('<figure class="ra-dg not-content" data-ra-dg="kernel-loop"');
    expect(html).not.toContain("data-ra-diagram");
    expect(html).toContain("<p>After.</p>");
  });

  it("the twin carries the text form in place of the drawing, for both spellings", () => {
    const base = { pagePath: "/concepts/x/", knownSlugs: new Set<string>() };
    for (const def of DIAGRAMS) {
      const expected = diagramMarkdown(def.name)!;
      expect(expected).toContain(`**Diagram: ${def.title}**`);
      expect(expected).toContain(textFormToMarkdown(def.text));
      const fromMdx = sourceToAgentMarkdown(`Intro.\n\n<Diagram name="${def.name}" />\n\nOutro.`, { ...base, mdx: true });
      const fromMd = sourceToAgentMarkdown(`Intro.\n\n<div data-ra-diagram="${def.name}"></div>\n\nOutro.`, { ...base, mdx: false });
      for (const md of [fromMdx, fromMd]) {
        expect(md).toBe(`Intro.\n\n${expected}\n\nOutro.`);
        expect(md).not.toMatch(/<svg|<div|<Diagram/);
      }
    }
  });

  it("the text form names what the drawing draws", () => {
    const text = (name: string) => diagramMarkdown(name) ?? "";
    for (const id of PHASES) expect(text("lifecycle")).toContain(`\`${id}\``);
    for (const t of HOOK_TIMINGS) expect(text("lifecycle")).toContain(`\`${t}\``);
    for (const l of LAYERS) for (const p of l.packages) expect(text("architecture")).toContain(`\`${p}\``);
    for (const s of [...LOOP_STEPS.map((x) => x.id), ...INNER_CAPABILITIES]) expect(text("kernel-loop")).toContain(`\`${s}\``);
    for (const [priority, name] of POLICIES) expect(text("gateway-flow")).toContain(`${priority}: ${name}`);
    for (const s of SOURCES) expect(text("gateway-flow")).toContain(s.toLowerCase());
    for (const r of STRATEGY_ROWS) expect(text("strategy-choice")).toContain(r.use);
    for (const e of TERMINAL_EVENTS) expect(text("streaming")).toContain(`\`${e}\``);
    for (const s of A2A_STEPS) expect(text("a2a-flow")).toContain(s.request);
    for (const s of ENTROPY_SOURCES) expect(text("rc-control-flow")).toContain(s);
    for (const d of CONTROLLER_DECISIONS) expect(text("rc-control-flow")).toContain(`\`${d}\``);
    for (const n of ["approveRun(runId)", "denyRun(runId, reason)", "awaiting-approval"]) expect(text("durable-approval")).toContain(n);
    for (const n of ["/ws/ingest", "CortexIngestService", "CortexEventBridge", "/ws/live/:agentId", "/api/runs"]) expect(text("cortex-connection")).toContain(n);
    for (const term of ["Builder", "Agent", "Run", "Runtime", "Harness", "Strategy", "Pass", "Kernel", "Iteration", "Exit gate", "Observability"]) {
      expect(text("how-it-fits")).toContain(`${term}`);
    }
  });
});

describe("markdown twins: Since markers and step lists", () => {
  const opts = { mdx: true, pagePath: "/guides/x/", knownSlugs: new Set<string>() };

  it("keeps <Since /> as text, under the heading it marked", () => {
    const md = sourceToAgentMarkdown('## Ollama Cloud <Since version="0.19" />\n\nBody.\n\nInline <Since version="0.20" type="updated" /> note.', opts);
    expect(md).toBe("## Ollama Cloud\n\n(since 0.19)\n\nBody.\n\nInline (updated in 0.20) note.");
    expect(sourceToAgentMarkdown('### Old <Since type="deprecated" />', opts)).toBe("### Old\n\n(deprecated)");
  });

  it("turns <ol>/<li> step wrappers into a numbered list, across code fences", () => {
    const src = [
      '<ol class="ra-steps">',
      "",
      "<li>",
      "",
      "**Install.**",
      "",
      "```bash",
      "bun add reactive-agents",
      "```",
      "",
      "</li>",
      "",
      "<li>",
      "",
      "```bash",
      "bun run agent.ts",
      "```",
      "",
      "</li>",
      "",
      "</ol>",
      "",
      "After.",
    ].join("\n");
    const md = sourceToAgentMarkdown(src, opts);
    expect(md).toBe("1. **Install.**\n\n```bash\nbun add reactive-agents\n```\n\n2.\n\n```bash\nbun run agent.ts\n```\n\nAfter.");
    expect(md).not.toMatch(/<\/?(ol|li)/);
  });

  it("the Installation and Quickstart twins hold no raw list tags", () => {
    for (const page of ["guides/installation.mdx", "guides/quickstart.mdx"]) {
      const body = readFileSync(resolve(CONTENT, page), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
      const md = sourceToAgentMarkdown(body, { ...opts, agentPrompt: "PROMPT" });
      const prose = md.replace(/```[\s\S]*?```/g, "");
      expect(prose).not.toMatch(/<\/?(ol|ul|li)\b/);
      expect(prose).toMatch(/^1\. /m);
      expect(prose).toMatch(/^2\. /m);
    }
  });
});

describe("sidebar group icons", () => {
  it("every sidebar group has exactly one icon, drawn in the shared stroke style", () => {
    expect(Object.keys(GROUP_ICONS).sort()).toEqual(DOCS_MAP_GROUPS.map((g) => g.name).sort());
    expect(DOCS_MAP_GROUPS.length).toBe(13);
    for (const body of Object.values(GROUP_ICONS)) {
      // shapes only; stroke, fill and size come from GroupIcon.astro
      expect(body.replace(/<(path|circle|rect) [^<>]*\/>/g, "")).toBe("");
      expect(body).not.toMatch(/stroke|fill|style|class/);
    }
    expect(new Set(Object.values(GROUP_ICONS)).size).toBe(13);
  });

  it("icons are decorative and appear on the home docs map and on overview page titles", () => {
    const icon = read("apps/docs/src/components/GroupIcon.astro");
    expect(icon).toContain('aria-hidden="true"');
    expect(icon).toContain('stroke="currentColor"');
    expect(read("apps/docs/src/components/DocsMap.astro")).toContain("<GroupIcon group={g.name} />{g.name}</a></h3>");
    const title = read("apps/docs/src/components/PageTitle.astro");
    expect(title).toContain("DOCS_MAP_GROUPS.find((g) => g.overview === `/${pageId}/`)?.name");
    expect(title).toContain("{overviewOf && <GroupIcon group={overviewOf} />}{data.title}");
  });
});
