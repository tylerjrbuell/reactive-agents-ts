/**
 * Small string builders for the hand-drawn docs diagrams (see ./index.ts).
 *
 * Diagrams are plain inline SVG built at build time: no client script, no
 * dependency. Every colour comes from a class styled in
 * src/styles/diagrams.css with the site's tokens, so both themes work and no
 * hex value lives here. Sizes are in viewBox units; each diagram ships a wide
 * and a narrow drawing so text is never scaled below 12 px (the figure's
 * container query picks one).
 */

/** Escape text for SVG and HTML content and attribute values. */
export const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** One drawing: its viewBox size and SVG body. */
export interface SvgArt {
  readonly w: number;
  readonly h: number;
  readonly body: string;
}

/** Type sizes (viewBox units). Nothing in a diagram is set smaller than `SUB`. */
export const TITLE = 14;
export const SUB = 13;
const LINE = 17;

export type BoxKind = "box" | "frame" | "accent" | "ghost" | "band" | "gate";

export interface BoxOptions {
  /** Visual role: a node, a containing frame, the accented node, a dashed node. */
  readonly kind?: BoxKind;
  readonly title?: string;
  /** Secondary lines under the title. */
  readonly sub?: string | readonly string[];
  /** Set the title in the monospace face (code names: packages, phase ids). */
  readonly mono?: boolean;
  /** Position in the step sequence (drives the hover/focus highlight). */
  readonly step?: number;
  /** Dashed outline: the node is optional. */
  readonly dashed?: boolean;
  /** Extra class on the group. */
  readonly cls?: string;
}

const subLines = (sub: BoxOptions["sub"]): readonly string[] =>
  sub === undefined ? [] : typeof sub === "string" ? [sub] : sub;

/** A node: rounded rectangle with a centred title and optional secondary lines. */
export function box(x: number, y: number, w: number, h: number, o: BoxOptions = {}): string {
  const kind = o.kind ?? "box";
  const subs = subLines(o.sub);
  const block = (o.title ? TITLE : 0) + subs.length * LINE;
  let ty = y + (h - block) / 2 + (o.title ? TITLE - 2 : SUB - 2);
  const cx = x + w / 2;
  const parts: string[] = [`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/>`];
  if (o.title) {
    parts.push(`<text class="dg-t${o.mono ? " dg-mono" : ""}" x="${cx}" y="${ty}" text-anchor="middle">${esc(o.title)}</text>`);
    ty += LINE;
  }
  for (const line of subs) {
    parts.push(`<text class="dg-s" x="${cx}" y="${ty}" text-anchor="middle">${esc(line)}</text>`);
    ty += LINE;
  }
  const classes = ["dg-node", `dg-${kind}`, o.dashed ? "dg-dashed" : "", o.step !== undefined ? "dg-step" : "", o.cls ?? ""]
    .filter(Boolean)
    .join(" ");
  const style = o.step !== undefined ? ` style="--i:${o.step}"` : "";
  return `<g class="${classes}"${style}>${parts.join("")}</g>`;
}

export interface FrameOptions {
  readonly title: string;
  readonly sub?: string;
  /** Put the secondary text on its own line (narrow drawings). */
  readonly stacked?: boolean;
  readonly kind?: "frame" | "accent-frame" | "loop-frame";
}

/** A containing frame: outline with its name and one line of meaning at the top left. */
export function frame(x: number, y: number, w: number, h: number, o: FrameOptions): string {
  const kind = o.kind ?? "frame";
  const tx = x + 14;
  const ty = y + 23;
  const sub = o.sub
    ? o.stacked
      ? `<text class="dg-s" x="${tx}" y="${ty + LINE}">${esc(o.sub)}</text>`
      : ""
    : "";
  const inlineSub = o.sub && !o.stacked ? `<tspan class="dg-s" dx="10">${esc(o.sub)}</tspan>` : "";
  return (
    `<g class="dg-node dg-${kind}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/>` +
    `<text class="dg-t" x="${tx}" y="${ty}">${esc(o.title)}${inlineSub}</text>${sub}</g>`
  );
}

/** Free text. `anchor` is the SVG text-anchor. */
export function label(x: number, y: number, text: string, cls = "dg-s", anchor: "start" | "middle" | "end" = "start"): string {
  return `<text class="${cls}" x="${x}" y="${y}" text-anchor="${anchor}">${esc(text)}</text>`;
}

/**
 * A connector. `d` is SVG path data; the arrowhead marker ids are scoped by
 * `uid` (see `defs`). `loop` draws it in the kernel-loop gradient.
 */
export function arrow(uid: string, d: string, o: { loop?: boolean; head?: boolean; dashed?: boolean } = {}): string {
  const head = o.head === false ? "" : ` marker-end="url(#${uid}-${o.loop ? "ah-loop" : "ah"})"`;
  const cls = ["dg-line", o.loop ? "dg-loop" : "", o.dashed ? "dg-dashed" : ""].filter(Boolean).join(" ");
  // Inline style, not a `stroke` attribute: the `.dg-line` rule in diagrams.css
  // sets a stroke, and any CSS rule beats an SVG presentation attribute, so the
  // attribute form drew the loop in the plain connector grey.
  const stroke = o.loop ? ` style="stroke:url(#${uid}-grad)"` : "";
  return `<path class="${cls}" d="${d}"${stroke}${head}/>`;
}

/** Arrowhead markers and the loop gradient, with ids unique to one drawing. */
export function defs(uid: string, w: number, h: number): string {
  const marker = (id: string, cls: string) =>
    `<marker id="${uid}-${id}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">` +
    `<path class="${cls}" d="M1 1.5 9 5 1 8.5z"/></marker>`;
  return (
    `<defs>${marker("ah", "dg-head")}${marker("ah-loop", "dg-head-loop")}` +
    `<linearGradient id="${uid}-grad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="${w}" y2="${h}">` +
    `<stop class="dg-g1" offset="0"/><stop class="dg-g2" offset="1"/></linearGradient></defs>`
  );
}

/** Approximate advance of the monospace face at `SUB` size, for chip widths. */
const MONO_CHAR = 7.9;

/**
 * Lay out code-name chips left to right, wrapping at `maxW`. Returns the SVG
 * and the height used, so the caller can size the band around it.
 */
export function chips(names: readonly string[], x: number, y: number, maxW: number): { svg: string; height: number } {
  const H = 26;
  const GAP = 8;
  let cx = x;
  let cy = y;
  const out: string[] = [];
  for (const name of names) {
    const w = Math.ceil(name.length * MONO_CHAR) + 18;
    if (cx > x && cx + w > x + maxW) {
      cx = x;
      cy += H + GAP;
    }
    out.push(
      `<g class="dg-node dg-chip"><rect x="${cx}" y="${cy}" width="${w}" height="${H}" rx="6"/>` +
        `<text class="dg-s dg-mono" x="${cx + w / 2}" y="${cy + 17.5}" text-anchor="middle">${esc(name)}</text></g>`,
    );
    cx += w + GAP;
  }
  return { svg: out.join(""), height: cy + H - y };
}
