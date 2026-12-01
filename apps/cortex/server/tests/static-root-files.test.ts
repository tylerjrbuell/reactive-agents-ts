/**
 * The built UI's root files (favicon, icons) are served as files, not as the SPA fallback; unknown
 * paths still get index.html and nothing outside the build directory is reachable.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("static root files", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cortex-static-"));
    mkdirSync(join(root, "ui"), { recursive: true });
    writeFileSync(join(root, "ui", "index.html"), "<!doctype html><title>spa</title>");
    writeFileSync(join(root, "ui", "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
    writeFileSync(join(root, "secret.txt"), "outside the build dir");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("serves favicon.svg as a file, other paths as the SPA, and nothing outside the build dir", async () => {
    const { startCortexServer } = await import("../index.js");
    const server = await startCortexServer({
      port: 0,
      dataDir: join(root, "data"),
      keysDir: join(root, "keys"),
      staticAssetsPath: join(root, "ui"),
      openBrowser: false,
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const icon = await fetch(`${base}/favicon.svg`);
      expect(icon.status).toBe(200);
      expect(icon.headers.get("content-type")).toContain("svg");
      expect(await icon.text()).toContain("<svg");

      const spa = await fetch(`${base}/lab`);
      expect(await spa.text()).toContain("<title>spa</title>");

      const escape = await fetch(`${base}/..%2Fsecret.txt`);
      expect(await escape.text()).not.toContain("outside the build dir");
    } finally {
      await server.stop();
    }
  }, 30_000);
});
