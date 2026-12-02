/**
 * Single token source and drift pins. The Vue blocks share the Svelte binding's token sheet
 * (`packages/svelte/src/components/styles.css`) instead of forking it, and the few pure-data
 * modules copied from the Svelte binding (icon set, label defaults, series colours) must stay equal
 * to the originals until they are hoisted into ui-core.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import * as vue from "../src/components/index.js";
import * as svelte from "../../svelte/src/components/card-labels.js";
import * as svelteComposer from "../../svelte/src/components/composer-labels.js";
import * as svelteContext from "../../svelte/src/components/context-labels.js";
import * as svelteSeries from "../../svelte/src/components/context-series.js";
import { RA_DEFAULT_ICONS as svelteIcons } from "../../svelte/src/components/icons.js";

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
    expect(pkg.peerDependencies.vue).toBe(">=3.0.0");
  });

  test("the package root stays free of the component and markdown subpaths (no parser or sanitiser at import)", () => {
    const index = read("src/index.ts");
    expect(index).not.toMatch(/components|markdown|marked|dompurify/);
    expect(read("src/components/index.ts")).not.toMatch(/from "(marked|dompurify)"/);
  });
});

describe("copied pure data stays equal to the Svelte binding's", () => {
  test("the icon set", () => {
    expect(vue.RA_DEFAULT_ICONS).toEqual(svelteIcons);
  });
  test("label defaults", () => {
    expect(vue.DEFAULT_APPROVAL_LABELS).toEqual(svelte.DEFAULT_APPROVAL_LABELS);
    expect(vue.DEFAULT_QUESTION_LABELS).toEqual(svelte.DEFAULT_QUESTION_LABELS);
    expect(vue.DEFAULT_LIST_FIELD_LABELS).toEqual(svelte.DEFAULT_LIST_FIELD_LABELS);
    expect(vue.DEFAULT_COMPOSER_LABELS).toEqual(svelteComposer.DEFAULT_COMPOSER_LABELS);
    expect(vue.DEFAULT_CONTEXT_LABELS).toEqual(svelteContext.DEFAULT_CONTEXT_LABELS);
  });
  test("context series colours and the label filler", () => {
    expect(vue.CONTEXT_SERIES_VAR).toEqual(svelteSeries.CONTEXT_SERIES_VAR);
    expect(vue.fillLabel("a {n} b", { n: 3 })).toBe(svelteContext.fillLabel("a {n} b", { n: 3 }));
  });
  test("the markdown pipeline files are line-for-line the Svelte ones, apart from the package name in one comment", () => {
    for (const file of ["render.ts", "decorate.ts"]) {
      const mine = read(`src/markdown/${file}`).replace("@reactive-agents/vue/markdown", "@reactive-agents/svelte/markdown");
      expect(mine).toBe(read(`../svelte/src/markdown/${file}`));
    }
  });
});
