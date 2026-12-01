// Seam pin (v0.20 launch audit L6): provider-layer log facts emitted outside a
// caller's Effect runtime (`tool-schema-repaired` from normalizeToolSchemaFor,
// `content-part-degraded` from the Ollama stream path) must never reach stdout.
// Effect's default logger writes logfmt through console.log, which corrupts
// piped output and stdio protocols (MCP stdio serve). The record stays
// observable on stderr.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { normalizeToolSchemaFor } from "../src/schema-utils.js";
import { reportContentDegradations } from "../src/content-parts.js";

type ConsoleSpy = ReturnType<typeof spyOn<Console, "log">>;

const written = (spy: ConsoleSpy): string =>
  spy.mock.calls.map((args) => args.map((a) => String(a)).join(" ")).join("\n");

describe("seam: provider log facts stay off stdout", () => {
  let logSpy: ConsoleSpy;
  let infoSpy: ConsoleSpy;
  let errorSpy: ConsoleSpy;

  beforeEach(() => {
    logSpy = spyOn(console, "log").mockImplementation(() => {});
    infoSpy = spyOn(console, "info").mockImplementation(() => {});
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    infoSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("tool-schema-repaired goes to stderr, nothing to stdout", () => {
    // Unique tool name: the repair fact is deduped per (tool, repairs) per process.
    const toolName = `stdout-pin-${Date.now()}-${Math.random()}`;
    normalizeToolSchemaFor(toolName, {
      type: "object",
      properties: { paths: { type: "array" } },
    });
    expect(written(logSpy)).toBe("");
    expect(written(infoSpy)).toBe("");
    const err = written(errorSpy);
    expect(err).toContain("tool-schema-repaired");
    expect(err).toContain(toolName);
  });

  it("content-part-degraded (sync report path) goes to stderr, nothing to stdout", () => {
    reportContentDegradations("ollama", "stdout-pin-model", [
      { partType: "image", mediaType: "image/png", bytes: 8, role: "user", reason: "model-no-image-input" },
    ]);
    expect(written(logSpy)).toBe("");
    expect(written(infoSpy)).toBe("");
    const err = written(errorSpy);
    expect(err).toContain("content-part-degraded");
    expect(err).toContain("stdout-pin-model");
  });
});
