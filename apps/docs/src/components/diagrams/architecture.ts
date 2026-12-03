/**
 * Architecture: the packages in layers, each depending only on layers below.
 *
 * Source: the `dependencies` of packages/<pkg>/package.json. The grouping into
 * layers is editorial; the direction is not: tests/diagrams.test.ts reads
 * every package.json and fails when a package named here is missing or
 * depends on a package in a layer above its own. Packages not drawn (UI
 * bindings, testing, replay, diagnose, the CLI tools) are left out to keep the
 * picture to what an agent runs on.
 */
import { arrow, chips, defs, esc, label, type SvgArt } from "./svg";
import type { TextForm } from "./text";

export interface Layer {
  readonly id: string;
  readonly title: string;
  readonly sub: string;
  /** Package directory names under packages/. */
  readonly packages: readonly string[];
  /** Dependency rank: a package may depend on its own rank or lower. */
  readonly rank: number;
}

/** Top (what you import) to bottom (what everything stands on). */
export const LAYERS: readonly Layer[] = [
  { id: "public", title: "Public package", sub: "what you install and import", packages: ["reactive-agents"], rank: 6 },
  { id: "runtime", title: "Runtime", sub: "builder and execution engine", packages: ["runtime"], rank: 5 },
  {
    id: "services",
    title: "Services around a run",
    sub: "optional: add what the agent needs",
    packages: ["guardrails", "cost", "identity", "interaction", "eval", "gateway", "channels", "a2a"],
    rank: 4,
  },
  {
    id: "harness",
    title: "Harness",
    sub: "what governs the model's work in a run",
    packages: ["reasoning", "tools", "verification", "judgment", "prompts", "reactive-intelligence"],
    rank: 3,
  },
  { id: "models", title: "Models and memory", sub: "llm-provider builds on memory", packages: ["llm-provider", "memory"], rank: 2 },
  { id: "observability", title: "Observability", sub: "every layer publishes events", packages: ["observability", "trace", "observe"], rank: 1 },
  { id: "foundation", title: "Foundation", sub: "event bus, shared types, Bun or Node support", packages: ["core", "runtime-shim"], rank: 0 },
];

const layer = (id: string): Layer => LAYERS.find((l) => l.id === id)!;

/** One layer band: name, meaning, package chips. Returns the SVG and its height. */
function band(l: Layer, x: number, y: number, w: number, subLines?: readonly string[]): { svg: string; h: number } {
  const stacked = subLines !== undefined;
  const lines = subLines ?? [l.sub];
  const header = stacked ? 33 + lines.length * 17 : 34;
  const row = chips(l.packages, x + 14, y + header, w - 28);
  const h = header + row.height + 12;
  const sub = stacked
    ? lines.map((line, i) => `<text class="dg-s" x="${x + 14}" y="${y + 40 + i * 17}">${esc(line)}</text>`).join("")
    : "";
  const inline = stacked ? "" : `<tspan class="dg-s" dx="10">${esc(l.sub)}</tspan>`;
  const kind = l.id === "harness" ? "accent-frame" : "frame";
  return {
    svg:
      `<g class="dg-node dg-${kind}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/>` +
      `<text class="dg-t" x="${x + 14}" y="${y + 23}">${esc(l.title)}${inline}</text>${sub}</g>${row.svg}`,
    h,
  };
}

const GAP = 16;

function wide(): SvgArt {
  const uid = "arw";
  const out: string[] = [];
  let y = 14;
  const down = (cx: number) => out.push(arrow(uid, `M${cx} ${y - GAP + 1}V${y - 2}`));
  for (const id of ["public", "runtime"]) {
    if (id !== "public") down(380);
    const b = band(layer(id), 20, y, 720);
    out.push(b.svg);
    y += b.h + GAP;
  }
  const columnTop = y;
  for (const id of ["services", "harness", "models"]) {
    down(290);
    const b = band(layer(id), 20, y, 540);
    out.push(b.svg);
    y += b.h + GAP;
  }
  // Observability sits beside the three middle layers: all of them publish to it.
  const obs = layer("observability");
  const obsH = y - GAP - columnTop;
  const side = band(obs, 576, columnTop, 164, ["every layer", "publishes events"]);
  out.push(side.svg.replace(`height="${side.h}"`, `height="${obsH}"`));
  down(380);
  const base = band(layer("foundation"), 20, y, 720);
  out.push(base.svg);
  y += base.h + 30;
  out.push(arrow(uid, `M26 ${y - 16}V${y + 2}`), label(38, y, "depends on: each layer uses only the layers below it"));
  const h = y + 14;
  return { w: 760, h, body: defs(uid, 760, h) + out.join("") };
}

function narrow(): SvgArt {
  const uid = "arn";
  const out: string[] = [];
  let y = 8;
  LAYERS.forEach((l, i) => {
    if (i > 0) out.push(arrow(uid, `M165 ${y - GAP + 1}V${y - 2}`));
    const b = band(l, 4, y, 322, [l.sub]);
    out.push(b.svg);
    y += b.h + GAP;
  });
  y += 12;
  out.push(arrow(uid, `M12 ${y - 16}V${y + 2}`), label(24, y, "depends on: only the layers below"));
  const h = y + 14;
  return { w: 330, h, body: defs(uid, 330, h) + out.join("") };
}

const names = (l: Layer): string => l.packages.map((p) => `\`${p}\``).join(", ");

export const architecture = {
  name: "architecture",
  title: "Package layers of Reactive Agents",
  desc:
    "A stack of layers, top to bottom: " +
    LAYERS.map((l) => `${l.title} (${l.packages.join(", ")})`).join("; ") +
    ". Each layer depends only on layers below it.",
  caption:
    "The packages in layers. Each layer uses only the layers below it; observability sits beside the middle layers because all of them publish events to it.",
  motion: false,
  wide,
  narrow,
  text: {
    intro: "The packages in layers, top to bottom. Each layer depends only on layers below it.",
    ordered: true,
    items: LAYERS.map((l) => `${l.title} (${l.sub}): ${names(l)}.`),
    outro: [
      "`llm-provider` depends on `memory`, not the other way round. Not shown: the UI bindings, `testing`, `replay`, `diagnose` and the CLI tools.",
    ],
  } satisfies TextForm,
};
