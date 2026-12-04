/**
 * The docs diagrams: hand-built inline SVG, drawn with the site's tokens.
 *
 * Each diagram is a module in this folder that returns two drawings (wide and
 * narrow) and a text form with the same facts. `renderDiagram` wraps them in
 * one `<figure>`: the drawings, a caption and a collapsed "Text version".
 * CSS (src/styles/diagrams.css) shows the drawing that fits the figure's
 * width, so text never scales under 12 px; nothing needs client script.
 *
 * How a page places one:
 *   - `.mdx`: `<Diagram name="how-it-fits" />` (./Diagram.astro).
 *   - `.md` (no components): a line `<div data-ra-diagram="lifecycle"></div>`,
 *     which `diagramsPlugin` replaces at build time.
 * The markdown twin of the page and the docs MCP get `diagramMarkdown(name)`
 * in its place (src/agent-docs/page-markdown.ts): an agent cannot read an SVG.
 *
 * Rules for a new diagram: every label is a name from the code or the
 * ontology (say where in the module header); colours only through the `dg-*`
 * classes; no text under `SUB` size; motion only via `motion: true` (the
 * step highlight on hover or focus, still under prefers-reduced-motion).
 */
import { esc, type SvgArt } from "./svg";
import { textFormToHtml, textFormToMarkdown, type TextForm } from "./text";
import { howItFits } from "./how-it-fits";
import { lifecycle } from "./lifecycle";
import { architecture } from "./architecture";
import { kernelLoop } from "./kernel-loop";
import { gatewayFlow } from "./gateway-flow";
import { strategyChoice } from "./strategy-choice";
import { streaming } from "./streaming";
import { a2aFlow } from "./a2a-flow";
import { rcControlFlow } from "./rc-control-flow";
import { durableApproval } from "./durable-approval";
import { cortexConnection } from "./cortex-connection";

export interface DiagramDef {
  readonly name: string;
  /** Accessible name (`<title>`). */
  readonly title: string;
  /** Short description of the drawing (`<desc>`). */
  readonly desc: string;
  /** Visible caption: the one claim the picture makes. */
  readonly caption: string;
  /** Step highlight on hover or keyboard focus. */
  readonly motion: boolean;
  readonly wide: () => SvgArt;
  readonly narrow: () => SvgArt;
  readonly text: TextForm;
}

export const DIAGRAMS: readonly DiagramDef[] = [
  howItFits,
  lifecycle,
  architecture,
  kernelLoop,
  gatewayFlow,
  strategyChoice,
  streaming,
  a2aFlow,
  rcControlFlow,
  durableApproval,
  cortexConnection,
];

export const diagramByName = (name: string): DiagramDef | undefined => DIAGRAMS.find((d) => d.name === name);

function svg(def: DiagramDef, variant: "wide" | "narrow"): string {
  const art = variant === "wide" ? def.wide() : def.narrow();
  const id = `ra-dg-${def.name}-${variant}`;
  // A motion diagram is focusable because focus does something: it plays the step highlight.
  const focus = def.motion ? ' tabindex="0"' : "";
  return (
    `<svg class="ra-dg-svg ra-dg-${variant}" viewBox="0 0 ${art.w} ${art.h}" width="${art.w}" height="${art.h}" role="img" ` +
    `aria-labelledby="${id}-t ${id}-d"${focus} xmlns="http://www.w3.org/2000/svg">` +
    `<title id="${id}-t">${esc(def.title)}</title><desc id="${id}-d">${esc(def.desc)}</desc>${art.body}</svg>`
  );
}

/** The figure for a diagram, as an HTML string. Throws on an unknown name so a typo fails the build. */
export function renderDiagram(name: string): string {
  const def = diagramByName(name);
  if (!def) throw new Error(`Unknown diagram "${name}". Known: ${DIAGRAMS.map((d) => d.name).join(", ")}`);
  return (
    `<figure class="ra-dg not-content" data-ra-dg="${def.name}"${def.motion ? " data-ra-dg-motion" : ""}>` +
    `<div class="ra-dg-art">${svg(def, "wide")}${svg(def, "narrow")}</div>` +
    `<figcaption class="ra-dg-caption">${esc(def.caption)}</figcaption>` +
    `<details class="ra-dg-text"><summary>Text version</summary>${textFormToHtml(def.text)}</details>` +
    `</figure>`
  );
}

/** The text form a markdown twin carries in place of the drawing; `undefined` for an unknown name. */
export function diagramMarkdown(name: string): string | undefined {
  const def = diagramByName(name);
  return def ? `**Diagram: ${def.title}**\n\n${textFormToMarkdown(def.text)}` : undefined;
}

/** The line a `.md` page writes where a diagram goes. */
export const DIAGRAM_PLACEHOLDER_RE = /^<div\s+data-ra-diagram="([\w-]+)"\s*>\s*<\/div>\s*$/;

interface HastLike {
  readonly type: string;
  readonly value?: string;
  readonly tagName?: string;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly children?: readonly HastLike[];
}

interface HastContext {
  replaceNode(node: HastLike, next: { type: "raw"; value: string }): void;
}

/**
 * The diagram a node stands for, if it is a placeholder. The placeholder
 * arrives in one of two shapes: with Sätteri's `rawHtml` feature (what the
 * Astro build of a `.md` page runs with) written HTML is parsed into elements,
 * so it is a `div` with a `dataRaDiagram` property; without it, it is one
 * `raw` HTML node.
 */
function placeholderName(node: HastLike): string | undefined {
  if (node.type === "raw") return DIAGRAM_PLACEHOLDER_RE.exec((node.value ?? "").trim())?.[1];
  if (node.type === "element" && node.tagName === "div") {
    const name = node.properties?.["dataRaDiagram"] ?? node.properties?.["data-ra-diagram"];
    return typeof name === "string" ? name : undefined;
  }
  return undefined;
}

function replacePlaceholders(ctx: HastContext, node: HastLike): void {
  for (const child of node.children ?? []) {
    const name = placeholderName(child);
    if (name !== undefined) ctx.replaceNode(child, { type: "raw", value: renderDiagram(name) });
    else replacePlaceholders(ctx, child);
  }
}

/**
 * Sätteri HAST plugin for `.md` pages: swaps each placeholder line for its
 * figure. `.mdx` pages use the component instead (MDX cannot take raw HTML
 * from a plugin).
 */
export const diagramsPlugin = {
  name: "ra-diagrams",
  after(root: HastLike, ctx: HastContext): void {
    replacePlaceholders(ctx, root);
  },
};

/** Astro integration that adds `diagramsPlugin` to the Markdown processor (same wiring as readable-tables.mjs). */
export function diagramsIntegration() {
  return {
    name: "ra-diagrams",
    hooks: {
      "astro:config:setup": ({ config, logger }: { config: { markdown?: { processor?: { options?: { hastPlugins?: unknown } } } }; logger: { warn(message: string): void } }) => {
        const hastPlugins = config.markdown?.processor?.options?.hastPlugins;
        if (Array.isArray(hastPlugins)) hastPlugins.push(diagramsPlugin);
        else logger.warn("The Markdown processor takes no HAST plugins; diagram placeholders in .md pages are not drawn.");
      },
    },
  };
}
