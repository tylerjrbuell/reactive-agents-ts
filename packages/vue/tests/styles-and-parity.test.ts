/**
 * Single token source and drift pins. The Vue blocks share the Svelte binding's token sheet
 * (`packages/svelte/src/components/styles.css`) instead of forking it, and the shared block code
 * (icon set, label defaults, series colours, markdown decorator) is re-exported from ui-core: the
 * pins assert identity with the ui-core value, so a copy cannot come back.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import * as vue from "../src/components/index.js";
import * as ui from "@reactive-agents/ui-core";
import { decorateRendered, installMarkdownHooks } from "../src/markdown/index.js";

const root = join(import.meta.dir, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");
const tokens = read("../svelte/src/components/styles.css");
const components = read("src/components/components.css");
const pkg: { exports: Record<string, unknown>; scripts: Record<string, string>; peerDependencies: Record<string, string>; peerDependenciesMeta: Record<string, { optional?: boolean }> } = JSON.parse(read("package.json"));

describe("one --ra-* token sheet", () => {
  test("components.css declares no --ra-* variable: it only reads them", () => {
    const declared = [...components.matchAll(/^\s*(--ra-[a-z0-9-]+)\s*:/gm)].map((m) => m[1]);
    expect(declared).toEqual([]);
  });

  test("every --ra-* variable the components read without a fallback is declared in the shared sheet", () => {
    const declaredInTokens = new Set([...tokens.matchAll(/^\s*(--ra-[a-z0-9-]+)\s*:/gm)].map((m) => m[1]));
    const used = [...components.matchAll(/var\((--ra-[a-z0-9-]+)\s*([,)])/g)];
    const bare = used.filter((m) => m[2] === ")").map((m) => m[1] ?? "");
    expect(bare.length).toBeGreaterThan(20);
    expect(bare.filter((name) => !declaredInTokens.has(name))).toEqual([]);
  });

  test("the build makes styles.css by concatenating the shared sheet with components.css, and ships it", () => {
    expect(pkg.scripts.build).toContain("../svelte/src/components/styles.css src/components/components.css > dist/styles.css");
    expect(pkg.exports["./styles.css"]).toBe("./dist/styles.css");
  });
});

describe("package surface", () => {
  test("subpaths: components and markdown; marked and dompurify are optional peers", () => {
    expect(Object.keys(pkg.exports).sort()).toEqual([".", "./components", "./markdown", "./styles.css"]);
    expect(pkg.peerDependenciesMeta.marked?.optional).toBe(true);
    expect(pkg.peerDependenciesMeta.dompurify?.optional).toBe(true);
    // 3.2 is the real floor: the run composables clean up with onScopeDispose (added in Vue 3.2).
    expect(pkg.peerDependencies.vue).toBe(">=3.2.0");
  });

  test("the package root stays free of the component and markdown subpaths (no parser or sanitiser at import)", () => {
    const index = read("src/index.ts");
    expect(index).not.toMatch(/components|markdown|marked|dompurify/);
    expect(read("src/components/index.ts")).not.toMatch(/from "(marked|dompurify)"/);
  });
});

describe("shared block data is the ui-core value, not a copy", () => {
  test("the icon set and lookup", () => {
    expect(vue.RA_DEFAULT_ICONS).toBe(ui.RA_DEFAULT_ICONS);
    expect(vue.iconMarkup).toBe(ui.iconMarkup);
  });
  test("label defaults", () => {
    expect(vue.DEFAULT_APPROVAL_LABELS).toBe(ui.DEFAULT_APPROVAL_LABELS);
    expect(vue.DEFAULT_QUESTION_LABELS).toBe(ui.DEFAULT_QUESTION_LABELS);
    expect(vue.DEFAULT_LIST_FIELD_LABELS).toBe(ui.DEFAULT_LIST_FIELD_LABELS);
    expect(vue.DEFAULT_COMPOSER_LABELS).toBe(ui.DEFAULT_COMPOSER_LABELS);
    expect(vue.DEFAULT_CONTEXT_LABELS).toBe(ui.DEFAULT_CONTEXT_LABELS);
    expect(vue.DEFAULT_RECEIPT_LABELS).toBe(ui.DEFAULT_RECEIPT_LABELS);
  });
  test("context series colours and the label filler", () => {
    expect(vue.CONTEXT_SERIES_VAR).toBe(ui.CONTEXT_SERIES_VAR);
    expect(vue.contextSeriesColor).toBe(ui.contextSeriesColor);
    expect(vue.fillLabel).toBe(ui.fillLabel);
  });
  test("the markdown decorator and hooks are the ui-core ones", () => {
    expect(decorateRendered).toBe(ui.decorateRendered);
    expect(installMarkdownHooks).toBe(ui.installMarkdownHooks);
  });
});
