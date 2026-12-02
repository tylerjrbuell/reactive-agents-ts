import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DOCS = resolve(import.meta.dir, "..");
const read = (p: string) => readFileSync(resolve(DOCS, p), "utf8");

/**
 * The COI service worker wraps every fetch of the pages that register it, and
 * a worker left registered on localhost:4321 intercepts other apps on that
 * origin. It must register only on the pages that embed StackBlitz.
 */
describe("coi-serviceworker scope", () => {
  it("is not registered by the site-wide head config", () => {
    const cfg = read("astro.config.mjs");
    expect(cfg).not.toMatch(/src:\s*['"]\/coi-serviceworker\.js['"]/);
  });

  it("cleans up previously registered workers on other pages", () => {
    expect(read("astro.config.mjs")).toContain("getRegistrations");
  });

  it("is registered by the playground page", () => {
    expect(read("src/pages/playground.astro")).toContain("/coi-serviceworker.js");
  });

  it("is registered by the embedded playground guide", () => {
    expect(read("src/content/docs/guides/playground.mdx")).toContain("/coi-serviceworker.js");
  });
});
