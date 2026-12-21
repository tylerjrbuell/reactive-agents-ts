// Run: bun test apps/cli/tests/cortex-argv.test.ts --timeout 15000
import { describe, expect, it, spyOn } from "bun:test";
import { resolve } from "node:path";
import { parseCortexArgv, printCortexHelp } from "../src/commands/cortex.js";

describe("rax cortex --help", () => {
  it("says a non-loopback host requires CORTEX_TOKEN (Cortex refuses such binds without it)", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      printCortexHelp();
      const text = log.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(text).toContain("requires CORTEX_TOKEN");
      expect(text).toContain("CORTEX_TOKEN      Access token");
      expect(text).not.toContain("has no auth");
    } finally {
      log.mockRestore();
    }
  });

  it("documents --mcp, --mcp-scopes, CORTEX_MCP_ENABLED, and CORTEX_MCP_SCOPES", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      printCortexHelp();
      const text = log.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(text).toContain("--mcp");
      expect(text).toContain("--mcp-scopes <scopes>");
      expect(text).toContain("CORTEX_MCP_ENABLED");
      expect(text).toContain("CORTEX_MCP_SCOPES");
    } finally {
      log.mockRestore();
    }
  });
});

describe("rax cortex argv", () => {
  it("leaves host unset by default (server binds 127.0.0.1)", () => {
    expect(parseCortexArgv([]).host).toBeUndefined();
  });

  it("--host sets the listen address", () => {
    expect(parseCortexArgv(["--host", "0.0.0.0", "--port", "4400"])).toMatchObject({ host: "0.0.0.0", port: 4400 });
  });

  it("--data-dir resolves to an absolute path; --migrate opts in; neither is set by default", () => {
    expect(parseCortexArgv(["--data-dir", "cortex-data", "--migrate"])).toMatchObject({
      dataDir: resolve("cortex-data"),
      migrate: true,
    });
    const plain = parseCortexArgv([]);
    expect(plain.dataDir).toBeUndefined();
    expect(plain.migrate).toBeUndefined();
    expect(() => parseCortexArgv(["--data-dir"])).toThrow("--data-dir requires a value");
  });

  it("--host without a value is an error", () => {
    expect(() => parseCortexArgv(["--host"])).toThrow("--host requires a value");
    expect(() => parseCortexArgv(["--host", "--no-open"])).toThrow("--host requires a value");
  });

  it("leaves mcp and mcpScopes unset by default", () => {
    const plain = parseCortexArgv([]);
    expect(plain.mcp).toBeUndefined();
    expect(plain.mcpScopes).toBeUndefined();
  });

  it("--mcp enables MCP and --mcp-scopes parses comma-separated read/write scopes", () => {
    const mcpOnly = parseCortexArgv(["--mcp"]);
    expect(mcpOnly.mcp).toBe(true);
    expect(mcpOnly.mcpScopes).toBeUndefined();

    const both = parseCortexArgv(["--mcp", "--mcp-scopes", "read,write"]);
    expect(both.mcp).toBe(true);
    expect(both.mcpScopes).toEqual(["read", "write"]);

    expect(parseCortexArgv(["--mcp-scopes", "read"]).mcpScopes).toEqual(["read"]);
    expect(parseCortexArgv(["--mcp-scopes", "write"]).mcpScopes).toEqual(["write"]);
    expect(parseCortexArgv(["--mcp-scopes", "read, write, read"]).mcpScopes).toEqual([
      "read",
      "write",
    ]);
  });

  it("rejects missing or invalid --mcp-scopes values", () => {
    expect(() => parseCortexArgv(["--mcp-scopes"])).toThrow("--mcp-scopes requires a value");
    expect(() => parseCortexArgv(["--mcp-scopes", "--no-open"])).toThrow(
      "--mcp-scopes requires a value",
    );
    expect(() => parseCortexArgv(["--mcp-scopes", ""])).toThrow(
      "--mcp-scopes must be a comma-separated list of 'read' and/or 'write'",
    );
    expect(() => parseCortexArgv(["--mcp-scopes", "read,"])).toThrow(
      "--mcp-scopes must be a comma-separated list of 'read' and/or 'write'",
    );
    expect(() => parseCortexArgv(["--mcp-scopes", "admin"])).toThrow(
      "--mcp-scopes must be a comma-separated list of 'read' and/or 'write'",
    );
    expect(() => parseCortexArgv(["--mcp-scopes", "read,delete"])).toThrow(
      "--mcp-scopes must be a comma-separated list of 'read' and/or 'write'",
    );
  });
});
