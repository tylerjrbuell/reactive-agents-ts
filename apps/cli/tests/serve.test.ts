// `rax serve` follows `rax run`'s usage rules (exit 2 on an unknown flag, a
// missing value or a bad --provider) and `--with-tools` enables the built-in
// tools, as `rax run --tools` does. The exit tests spawn a real child `rax`;
// a parse error exits before any server binds.
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { EXIT_CODES } from "../src/process-contract.js";
import { parseServeArgs, serveAgentBuilder } from "../src/commands/serve.js";

const CLI_ENTRY = resolve(import.meta.dir, "../src/index.ts");
// A child that wrongly starts a server keeps running; this cap fails the test instead of hanging it.
const CHILD_TIMEOUT_MS = 45_000;

function serve(args: readonly string[]): { code: number | null; err: string } {
  const r = spawnSync("bun", [CLI_ENTRY, "serve", ...args], {
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
    env: { ...process.env, NO_COLOR: "1" },
  });
  return { code: r.status, err: r.stderr };
}

describe("rax serve: usage errors exit 2", () => {
  it("an unknown flag", () => {
    const r = serve(["--port", "0", "--bogus"]);
    expect(r.code).toBe(EXIT_CODES.usage);
    expect(r.err).toContain("Unknown option: --bogus");
  }, CHILD_TIMEOUT_MS + 15_000);

  it("a bad --provider and a missing --provider value", () => {
    const bad = serve(["--provider", "nope"]);
    expect(bad.code).toBe(EXIT_CODES.usage);
    expect(bad.err).toContain('Unknown provider: "nope"');
    const missing = serve(["--provider"]);
    expect(missing.code).toBe(EXIT_CODES.usage);
    expect(missing.err).toContain("Missing value for --provider");
  }, 2 * CHILD_TIMEOUT_MS + 15_000);

  it("a port that is not a number", () => {
    const r = serve(["--port", "abc"]);
    expect(r.code).toBe(EXIT_CODES.usage);
    expect(r.err).toContain("Invalid --port");
  }, CHILD_TIMEOUT_MS + 15_000);
});

describe("rax serve: builder", () => {
  it("parses the flags", () => {
    expect(parseServeArgs(["--port", "4000", "--provider", "test", "--with-tools", "--with-memory", "enhanced"])).toEqual({
      protocol: "a2a",
      transport: "http",
      steering: false,
      allowUnauthenticatedSteering: false,
      port: 4000,
      provider: "test",
      withTools: true,
      withReasoning: false,
      enableMemory: true,
      memoryEnhanced: true,
      trustFile: false,
      allowFileEndpoint: false,
      exposeTools: false,
    });
  });

  it("--with-tools enables the built-in tools (like rax run --tools)", async () => {
    const { builder } = await serveAgentBuilder(parseServeArgs(["--with-tools"]));
    expect(builder.toConfig().tools?.builtins).toBe(true);
  });

  it("without --with-tools there are no tools", async () => {
    const { builder } = await serveAgentBuilder(parseServeArgs([]));
    expect(builder.toConfig().tools).toBeUndefined();
  });
});
