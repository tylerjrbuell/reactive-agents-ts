// `rax serve --protocol mcp` (plan 2026-09-16-agent-as-mcp-server, Task 7):
// a real child `rax` on the keyless test provider, driven by real MCP SDK
// clients over streamable HTTP and over stdio. The stdio tests also prove
// stdout carries nothing but JSON-RPC. Every child is killed in teardown.
import { afterEach, describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { EXIT_CODES } from "../src/process-contract.js";
import { parseServeArgs } from "../src/commands/serve.js";
import { mcpRunOptions, parseAllowedHosts, resolveMcpToken, stdioHostArgs } from "../src/commands/serve-mcp.js";

const CLI_ENTRY = resolve(import.meta.dir, "../src/index.ts");
const AGENT_SPEC = join(resolve(import.meta.dir, "fixtures/agents"), "test-helper.agent.json");
// Each child cold-starts `bun src/index.ts`: seconds under full-suite load.
const CHILD_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = CHILD_TIMEOUT_MS + 30_000;
/** The keyless test provider's answer when no scenario is set. */
const TEST_ANSWER = "Test response.";
// String-only env (StdioClientTransport's type) without RA_MCP_* from the outer shell.
const ENV: Record<string, string> = Object.fromEntries(
  Object.entries({ ...process.env, NO_COLOR: "1" }).filter(
    (e): e is [string, string] => e[1] !== undefined && !e[0].startsWith("RA_MCP_"),
  ),
);

const children: ChildProcess[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

function spawnServe(args: readonly string[], env: Record<string, string> = {}): ChildProcess {
  const child = spawn("bun", [CLI_ENTRY, "serve", ...args], { env: { ...ENV, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  return child;
}

function exited(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((done) => child.once("exit", (code) => done(code)));
}

function textOf(result: CallToolResult): string {
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

/** Resolve with the first stdout match of `pattern`, or reject on timeout or exit. */
function waitForStdout(child: ChildProcess, pattern: RegExp): Promise<RegExpMatchArray> {
  return new Promise((done, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => reject(new Error(`timed out; stdout: ${out}\nstderr: ${err}`)), CHILD_TIMEOUT_MS);
    child.stderr?.on("data", (d: Buffer) => (err += d.toString()));
    child.stdout?.on("data", (d: Buffer) => {
      out += d.toString();
      const m = out.match(pattern);
      if (m) {
        clearTimeout(timer);
        done(m);
      }
    });
    child.once("exit", (code) => reject(new Error(`exited ${code}; stdout: ${out}\nstderr: ${err}`)));
  });
}

describe("rax serve --protocol mcp: flags", () => {
  it("defaults to a2a over http on 3000; mcp defaults to port 3001", () => {
    expect(parseServeArgs([])).toMatchObject({ protocol: "a2a", transport: "http", port: 3000 });
    expect(parseServeArgs(["--protocol", "mcp"])).toMatchObject({ protocol: "mcp", transport: "http", port: 3001 });
    expect(parseServeArgs(["--protocol", "mcp", "--transport", "stdio"])).toMatchObject({ transport: "stdio" });
  });

  it("--response-format and --run-timeout-ms parse for mcp; absent flags leave no keys", () => {
    expect(parseServeArgs(["--protocol", "mcp", "--response-format", "json", "--run-timeout-ms", "2147483647"])).toMatchObject({
      responseFormat: "json",
      runTimeoutMs: 2147483647,
    });
    const defaults = parseServeArgs(["--protocol", "mcp"]);
    expect("responseFormat" in defaults).toBe(false);
    expect("runTimeoutMs" in defaults).toBe(false);
    expect(mcpRunOptions({ name: "a", port: 1, argv: [] })).toEqual({});
    expect(mcpRunOptions({ name: "a", port: 1, argv: [], responseFormat: "json", runTimeoutMs: 5 })).toEqual({
      responseFormat: "json",
      runTimeoutMs: 5,
    });
  });

  it("RA_MCP_TOKEN resolves in one place; empty counts as unset", () => {
    expect(resolveMcpToken({})).toBeUndefined();
    expect(resolveMcpToken({ RA_MCP_TOKEN: "" })).toBeUndefined();
    expect(resolveMcpToken({ RA_MCP_TOKEN: "t" })).toBe("t");
  });

  it("allowUnauthenticatedSteering reaches serveMCP only with --steering and the flag", () => {
    const base = { name: "a", port: 1, argv: [] };
    expect(mcpRunOptions({ ...base, steering: true, allowUnauthenticatedSteering: true })).toEqual({
      steering: true,
      allowUnauthenticatedSteering: true,
    });
    expect(mcpRunOptions({ ...base, steering: true })).toEqual({ steering: true });
    expect(mcpRunOptions({ ...base, allowUnauthenticatedSteering: true })).toEqual({});
    expect(parseServeArgs(["--protocol", "mcp", "--steering", "--allow-unauthenticated-steering"])).toMatchObject({
      steering: true,
      allowUnauthenticatedSteering: true,
    });
  });

  it("stdio host args replay the flags with an absolute --agent path", () => {
    expect(stdioHostArgs(["--agent", "a.json", "--protocol", "mcp", "--transport", "stdio"], "/work")).toEqual([
      "serve", "--agent", "/work/a.json", "--protocol", "mcp", "--transport", "stdio",
    ]);
  });

  it("RA_MCP_ALLOWED_HOSTS is a comma list; blank means the runtime default", () => {
    expect(parseAllowedHosts(" a.example.com, 10.0.0.5 ,,")).toEqual(["a.example.com", "10.0.0.5"]);
    expect(parseAllowedHosts(undefined)).toBeUndefined();
    expect(parseAllowedHosts(" , ")).toBeUndefined();
  });

  it.each([
    [["--protocol", "grpc"], 'Unknown --protocol: "grpc". Valid: a2a, mcp'],
    [["--transport", "ws"], 'Unknown --transport: "ws". Valid: http, stdio'],
    [["--transport", "stdio"], "--transport stdio needs --protocol mcp"],
    [["--protocol", "mcp", "--transport", "stdio", "--port", "0"], "--port has no effect with --transport stdio"],
    [["--protocol", "mcp", "--response-format", "xml"], 'Invalid --response-format: "xml". Valid: text, json'],
    [["--protocol", "mcp", "--response-format"], "Missing value for --response-format"],
    [["--protocol", "mcp", "--run-timeout-ms", "0"], 'Invalid --run-timeout-ms: "0"'],
    [["--protocol", "mcp", "--run-timeout-ms", "2147483648"], 'Invalid --run-timeout-ms: "2147483648"'],
    [["--protocol", "mcp", "--run-timeout-ms", "1.5"], 'Invalid --run-timeout-ms: "1.5"'],
    [["--response-format", "json"], "--response-format needs --protocol mcp"],
    [["--run-timeout-ms", "1000"], "--run-timeout-ms needs --protocol mcp"],
    [["--steering"], "--steering needs --protocol mcp"],
    [["--protocol", "mcp", "--steering", "--port", "0"], "--steering over HTTP needs RA_MCP_TOKEN"],
    [["--protocol", "mcp", "--allow-unauthenticated-steering"], "--allow-unauthenticated-steering needs --steering"],
  ])("%p exits 2", async (args, message) => {
    const child = spawnServe(args);
    let err = "";
    child.stderr?.on("data", (d: Buffer) => (err += d.toString()));
    expect(await exited(child)).toBe(EXIT_CODES.usage);
    expect(err).toContain(message);
  }, TEST_TIMEOUT_MS);
});

describe("rax serve --protocol mcp --transport http", () => {
  it("prints the URL and host config, answers run_agent, stops on SIGTERM", async () => {
    const child = spawnServe(["--protocol", "mcp", "--port", "0", "--name", "helper"]);
    const [, url] = await waitForStdout(child, /MCP server listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)\s[\s\S]*mcpServers[^\n]*\n/);
    const client = new Client({ name: "rax-serve-test", version: "0.0.0" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["run_agent"]);
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "What is 2+2?" } })) as CallToolResult;
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toBe(TEST_ANSWER);

    child.kill("SIGTERM");
    expect(await exited(child)).toBe(0);
  }, TEST_TIMEOUT_MS);

  it("--response-format json reaches the server: the text block is the JSON result", async () => {
    const child = spawnServe(["--protocol", "mcp", "--port", "0", "--response-format", "json", "--run-timeout-ms", "60000"]);
    const [, url] = await waitForStdout(child, /MCP server listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)\s[\s\S]*mcpServers[^\n]*\n/);
    const client = new Client({ name: "rax-serve-test", version: "0.0.0" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "hi" } })) as CallToolResult;
    const parsed: unknown = JSON.parse(textOf(result));
    expect(JSON.stringify(parsed)).toContain(TEST_ANSWER);
    expect(textOf(result)).not.toBe(TEST_ANSWER);
  }, TEST_TIMEOUT_MS);

  it("serves an --agent file under its own name", async () => {
    const child = spawnServe(["--agent", AGENT_SPEC, "--protocol", "mcp", "--port", "0"]);
    const [line, url] = await waitForStdout(child, /MCP server listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)\s[\s\S]*mcpServers[^\n]*\n/);
    expect(line).toContain(`"rax-test-helper":{"url":"${url}"}`);
    const client = new Client({ name: "rax-serve-test", version: "0.0.0" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "hi" } })) as CallToolResult;
    expect(textOf(result)).toBe(TEST_ANSWER);
  }, TEST_TIMEOUT_MS);

  it("a wildcard RA_MCP_HOST serves with RA_MCP_ALLOWED_HOSTS; the banner shows the first allowed host", async () => {
    const token = "test-token";
    const child = spawnServe(["--protocol", "mcp", "--port", "0"], {
      RA_MCP_HOST: "0.0.0.0",
      RA_MCP_TOKEN: token,
      RA_MCP_ALLOWED_HOSTS: "127.0.0.1",
    });
    // The wildcard is not an address clients can use (the Host check refuses it), so the URL printed is one they can.
    const [, url] = await waitForStdout(child, /MCP server listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)\s[\s\S]*mcpServers[^\n]*\n/);
    const client = new Client({ name: "rax-serve-test", version: "0.0.0" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "hi" } })) as CallToolResult;
    expect(textOf(result)).toBe(TEST_ANSWER);
  }, TEST_TIMEOUT_MS);

  it("--steering with RA_MCP_TOKEN lists steer_run; --allow-unauthenticated-steering lifts the token need", async () => {
    const token = "test-token";
    const child = spawnServe(["--protocol", "mcp", "--port", "0", "--steering"], { RA_MCP_TOKEN: token });
    const [, url] = await waitForStdout(child, /MCP server listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)\s[\s\S]*mcpServers[^\n]*\n/);
    const client = new Client({ name: "rax-serve-test", version: "0.0.0" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
    );
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["run_agent", "steer_run"]);

    const open = spawnServe(["--protocol", "mcp", "--port", "0", "--steering", "--allow-unauthenticated-steering"]);
    const [, openUrl] = await waitForStdout(open, /MCP server listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)\s[\s\S]*mcpServers[^\n]*\n/);
    const openClient = new Client({ name: "rax-serve-test", version: "0.0.0" });
    clients.push(openClient);
    await openClient.connect(new StreamableHTTPClientTransport(new URL(openUrl)));
    expect((await openClient.listTools()).tools.map((t) => t.name)).toContain("steer_run");
  }, TEST_TIMEOUT_MS);

  it("a wildcard RA_MCP_HOST without RA_MCP_ALLOWED_HOSTS exits 2 naming the variable", async () => {
    const child = spawnServe(["--protocol", "mcp", "--port", "0"], { RA_MCP_HOST: "0.0.0.0", RA_MCP_TOKEN: "test-token" });
    let err = "";
    child.stderr?.on("data", (d: Buffer) => (err += d.toString()));
    expect(await exited(child)).toBe(EXIT_CODES.usage);
    expect(err).toContain("RA_MCP_ALLOWED_HOSTS");
    expect(err).not.toContain("    at ");
  }, TEST_TIMEOUT_MS);
});

describe("rax serve --protocol mcp --transport stdio", () => {
  it("stdout carries only JSON-RPC; closing stdin exits 0", async () => {
    const child = spawnServe(["--protocol", "mcp", "--transport", "stdio"]);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    const send = (msg: object) => child.stdin?.write(`${JSON.stringify(msg)}\n`);
    const responseCount = () => stdout.split("\n").filter((l) => l.includes('"id"')).length;
    const until = async (n: number) => {
      const end = Date.now() + CHILD_TIMEOUT_MS;
      while (responseCount() < n) {
        if (Date.now() > end) throw new Error(`no response ${n}; stdout: ${stdout}\nstderr: ${stderr}`);
        await Bun.sleep(50);
      }
    };

    send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
    });
    await until(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_agent", arguments: { input: "What is 2+2?" } } });
    await until(2);
    child.stdin?.end();
    expect(await exited(child)).toBe(0);

    const lines = stdout.split("\n").filter((l) => l.length > 0);
    for (const line of lines) expect(JSON.parse(line)).toMatchObject({ jsonrpc: "2.0" });
    const call = lines.map((l) => JSON.parse(l) as { id?: number; result?: CallToolResult }).find((m) => m.id === 2);
    expect(call?.result && textOf(call.result)).toBe(TEST_ANSWER);
    // The banner and the host config went to stderr.
    expect(stderr).toContain('"args":["serve","--protocol","mcp","--transport","stdio"]');
  }, TEST_TIMEOUT_MS);

  it("--steering on stdio needs no token and lists steer_run; the default does not", async () => {
    const names = async (extra: readonly string[]): Promise<string[]> => {
      const transport = new StdioClientTransport({
        command: "bun",
        args: [CLI_ENTRY, "serve", "--protocol", "mcp", "--transport", "stdio", ...extra],
        env: ENV,
        stderr: "pipe",
      });
      const client = new Client({ name: "rax-serve-test", version: "0.0.0" });
      clients.push(client);
      await client.connect(transport);
      return (await client.listTools()).tools.map((t) => t.name);
    };
    expect(await names([])).toEqual(["run_agent"]);
    expect(await names(["--steering"])).toEqual(["run_agent", "steer_run"]);
  }, TEST_TIMEOUT_MS);

  it("an SDK stdio client runs an --agent file with no stray stdout", async () => {
    const transport = new StdioClientTransport({
      command: "bun",
      args: [CLI_ENTRY, "serve", "--agent", AGENT_SPEC, "--protocol", "mcp", "--transport", "stdio"],
      env: ENV,
      stderr: "pipe",
    });
    const stdoutErrors: Error[] = [];
    transport.onerror = (e) => stdoutErrors.push(e);
    const client = new Client({ name: "rax-serve-test", version: "0.0.0" });
    clients.push(client);
    await client.connect(transport);

    expect(client.getServerVersion()?.name).toBe("rax-test-helper");
    const result = (await client.callTool({ name: "run_agent", arguments: { input: "hi" } })) as CallToolResult;
    expect(textOf(result)).toBe(TEST_ANSWER);
    // A non-JSON-RPC stdout line surfaces as a transport parse error.
    expect(stdoutErrors).toEqual([]);
  }, TEST_TIMEOUT_MS);
});
