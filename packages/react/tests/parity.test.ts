/**
 * Parity guards between the React blocks and the Svelte blocks: the export set, the shared
 * strings/icons/colour ids (one copy in ui-core, the Svelte copies must not drift), and the
 * stylesheet rule that React never forks the `--ra-*` tokens.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerSvelteLoader } from "../../svelte/tests/render.js";
import * as ui from "@reactive-agents/ui-core";
import * as R from "../src/components/index.js";
import * as RMarkdown from "../src/markdown/index.js";

registerSvelteLoader();
const S = await import("../../svelte/src/components/index.js");
const SMarkdown = await import("../../svelte/src/markdown/index.js");
const sLabels = { ...(await import("../../svelte/src/components/card-labels.js")), ...(await import("../../svelte/src/components/composer-labels.js")), ...(await import("../../svelte/src/components/context-labels.js")) };
const sIcons = await import("../../svelte/src/components/icons.js");
const sSeries = await import("../../svelte/src/components/context-series.js");

const HERE = import.meta.dir;
const TOKEN_SHEET = join(HERE, "../../svelte/src/components/styles.css");
const BLOCK_SHEET = join(HERE, "../src/components.css");

describe("export parity with @reactive-agents/svelte/components", () => {
  // Svelte-only mechanisms and their React counterparts (a Svelte action, a Svelte context pair).
  const COUNTERPART: Readonly<Record<string, string>> = {
    tooltip: "useTooltip",
    setIconRegistry: "IconRegistryProvider",
    getIconRegistry: "useIconRegistry",
    setToaster: "ToasterProvider",
    getToaster: "useToaster",
  };
  const exportsOf = (m: object): string[] => Object.keys(m).filter((k) => !k.startsWith("__"));
  test("every Svelte block, constant and helper has a React export of the same name (or a documented counterpart)", () => {
    const missing = exportsOf(S).filter((name) => !(name in R) && !(COUNTERPART[name] !== undefined && COUNTERPART[name] in R));
    expect(missing).toEqual([]);
    for (const [svelteName, reactName] of Object.entries(COUNTERPART)) {
      expect(svelteName in S, svelteName).toBe(true);
      expect(typeof (R as Record<string, unknown>)[reactName], reactName).toBe("function");
    }
  });
  test("the markdown subpath exports the same names as the Svelte one", () => {
    expect(exportsOf(SMarkdown).filter((n) => !(n in RMarkdown))).toEqual([]);
  });
});

describe("shared strings, icons and colour ids have one source (ui-core)", () => {
  test("the Svelte label defaults equal the ui-core defaults", () => {
    for (const name of ["DEFAULT_APPROVAL_LABELS", "DEFAULT_QUESTION_LABELS", "DEFAULT_LIST_FIELD_LABELS", "DEFAULT_COMPOSER_LABELS", "DEFAULT_CONTEXT_LABELS"] as const) {
      expect(sLabels[name], name).toEqual(ui[name]);
      expect(R[name], name).toBe(ui[name]);
    }
    expect(sLabels.fillLabel("{a} and {b}", { a: 1, b: "x" })).toBe(ui.fillLabel("{a} and {b}", { a: 1, b: "x" }));
  });
  test("the Svelte icon set and context series equal the ui-core ones", () => {
    expect(sIcons.RA_DEFAULT_ICONS).toEqual(ui.RA_DEFAULT_ICONS);
    expect(sIcons.iconMarkup("send", { send: "<x/>" })).toBe(ui.iconMarkup("send", { send: "<x/>" }));
    expect(sSeries.CONTEXT_SERIES_VAR).toEqual(ui.CONTEXT_SERIES_VAR);
    for (const id of Object.keys(ui.CONTEXT_SERIES_VAR) as (keyof typeof ui.CONTEXT_SERIES_VAR)[]) expect(sSeries.contextSeriesColor(id)).toBe(ui.contextSeriesColor(id));
  });
});

describe("one token source for the stylesheet", () => {
  const tokens = readFileSync(TOKEN_SHEET, "utf8");
  const blocks = readFileSync(BLOCK_SHEET, "utf8");
  const defined = new Set([...tokens.matchAll(/^\s*(--ra-[a-z0-9-]+)\s*:/gm)].map((m) => m[1]));

  test("components.css declares no --ra-* token (they live in the Svelte styles.css only)", () => {
    expect([...blocks.matchAll(/^\s*(--ra-[a-z0-9-]+)\s*:/gm)].map((m) => m[1])).toEqual([]);
    expect(blocks).not.toMatch(/:root\s*\{/);
    expect(blocks).not.toMatch(/\[data-ra-theme/);
  });
  test("every --ra-* variable a block rule reads is a documented token, or carries a fallback", () => {
    const bare: string[] = [];
    for (const m of blocks.matchAll(/var\((--ra-[a-z0-9-]+)(\s*,)?/g)) {
      const name = m[1]!;
      if (!defined.has(name) && m[2] === undefined) bare.push(name);
    }
    expect([...new Set(bare)]).toEqual([]);
  });
  test("the build joins the two files: tokens first, then the block rules", () => {
    const script = readFileSync(join(HERE, "../scripts/build-styles.mjs"), "utf8");
    expect(script).toContain("svelte");
    expect(script).toContain("components.css");
    expect(script.indexOf("tokens")).toBeLessThan(script.indexOf("blocks}"));
  });
  test("the tooltip bubble rules (.ra-tip) ship with the token sheet, so the React tooltip is styled by the same file", () => {
    expect(tokens).toContain(".ra-tip");
  });
});
