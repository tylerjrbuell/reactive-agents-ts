/**
 * Parity guards between the React blocks and the Svelte blocks: the export set, the shared
 * strings/icons/colour ids (one copy in ui-core, re-exported by Svelte and Vue), and the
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
  // Blocks that ship in the Svelte binding first. Each entry is a debt with a release: remove it when the React block lands.
  // Empty since 0.20.1 (ReceiptCard was Svelte-only in 0.20.0; the React block landed in 0.20.1).
  const SVELTE_FIRST: ReadonlySet<string> = new Set<string>([]);
  const exportsOf = (m: object): string[] => Object.keys(m).filter((k) => !k.startsWith("__"));
  test("every Svelte block, constant and helper has a React export of the same name (or a documented counterpart)", () => {
    const missing = exportsOf(S).filter(
      (name) => !(name in R) && !(COUNTERPART[name] !== undefined && COUNTERPART[name] in R) && !SVELTE_FIRST.has(name),
    );
    expect(missing).toEqual([]);
    // A Svelte-first entry must be real debt: exported by Svelte and still absent from React.
    for (const name of SVELTE_FIRST) {
      expect(name in S, name).toBe(true);
      expect(name in R, `${name} now has a React export: remove it from SVELTE_FIRST`).toBe(false);
    }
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
  test("the Svelte and React label defaults are the ui-core objects (identity, not copies)", () => {
    for (const name of ["DEFAULT_APPROVAL_LABELS", "DEFAULT_QUESTION_LABELS", "DEFAULT_LIST_FIELD_LABELS", "DEFAULT_COMPOSER_LABELS", "DEFAULT_CONTEXT_LABELS", "DEFAULT_RECEIPT_LABELS"] as const) {
      expect(S[name], name).toBe(ui[name]);
      expect(R[name], name).toBe(ui[name]);
    }
    expect(S.fillLabel).toBe(ui.fillLabel);
  });
  test("the Svelte icon set, icon lookup and context series are the ui-core ones (identity)", () => {
    expect(S.RA_DEFAULT_ICONS).toBe(ui.RA_DEFAULT_ICONS);
    expect(S.iconMarkup).toBe(ui.iconMarkup);
    expect(S.CONTEXT_SERIES_VAR).toBe(ui.CONTEXT_SERIES_VAR);
    expect(S.contextSeriesColor).toBe(ui.contextSeriesColor);
  });
  test("the Svelte markdown decorator is the ui-core one (identity)", () => {
    expect(SMarkdown.decorateRendered).toBe(ui.decorateRendered);
    expect(SMarkdown.installMarkdownHooks).toBe(ui.installMarkdownHooks);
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
