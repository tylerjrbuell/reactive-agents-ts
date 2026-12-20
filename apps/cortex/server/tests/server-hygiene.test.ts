import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { startCortexServer } from "../index.js";
import { rmTmpDirs, tmpDir } from "./helpers/tmp-db.js";

afterAll(() => rmTmpDirs());

function rawGet(port: number, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: rawPath }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
  });
}

describe("server isolation and static path hygiene", () => {
  test("blocks /_app/.. traversal and isolates /api/runs/failures to dataDir/traces", async () => {
    const dataDir = tmpDir("cortex-hygiene-data");
    const keysDir = tmpDir("cortex-hygiene-keys");
    const staticParent = tmpDir("cortex-hygiene-static");
    const staticDir = join(staticParent, "build");
    mkdirSync(join(staticDir, "_app"), { recursive: true });
    writeFileSync(join(staticDir, "_app", "ok.js"), "console.log('ok');");
    writeFileSync(join(staticDir, "secret-in-root.txt"), "root-secret");
    writeFileSync(join(staticParent, "secret-outside.txt"), "outside-secret");
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Cortex</title>");

    const server = await startCortexServer({
      port: 0,
      dbPath: join(dataDir, "cortex.db"),
      dataDir,
      keysDir,
      staticAssetsPath: staticDir,
      openBrowser: false,
      migrateLegacyData: false,
    });
    try {
      expect(server.port).toBeGreaterThan(0);

      const okRes = await rawGet(server.port, "/_app/ok.js");
      expect(okRes.status).toBe(200);
      expect(okRes.body).toBe("console.log('ok');");

      const traversalOutside = await rawGet(server.port, "/_app/../../secret-outside.txt");
      expect(traversalOutside.body).not.toContain("outside-secret");

      const encodedOutside = await rawGet(server.port, "/_app/%2e%2e/%2e%2e/secret-outside.txt");
      expect(encodedOutside.body).not.toContain("outside-secret");

      const slashEncodedOutside = await rawGet(server.port, "/_app/..%2f..%2fsecret-outside.txt");
      expect(slashEncodedOutside.status).toBe(404);
      expect(slashEncodedOutside.body).not.toContain("outside-secret");

      const failuresRes = await fetch(`http://127.0.0.1:${server.port}/api/runs/failures?window=all`);
      expect(failuresRes.status).toBe(200);
      const body = (await failuresRes.json()) as { matched: number; sample: { considered: number } };
      expect(body.matched).toBe(0);
      expect(body.sample.considered).toBe(0);
    } finally {
      await server.stop();
    }
  });
});
