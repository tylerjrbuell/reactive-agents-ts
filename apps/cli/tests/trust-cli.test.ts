import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mineTrustSuggestions,
  parseTtlDuration,
  runTrust,
} from "../src/commands/trust.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("rax trust — schema validation & round-trip", () => {
  test("parseTtlDuration parses valid durations and rejects invalid strings", () => {
    expect(parseTtlDuration("30m")).toBe(30 * 60_000);
    expect(parseTtlDuration("24h")).toBe(24 * 3_600_000);
    expect(parseTtlDuration("7d")).toBe(7 * 86_400_000);
    expect(parseTtlDuration("90s")).toBe(90_000);
    expect(parseTtlDuration("0m")).toBeUndefined();
    expect(parseTtlDuration("forever")).toBeUndefined();
  });

  test("rejects bare interpreters and mid-command wildcards with exit code 2", async () => {
    const dir = makeTempDir("rax-trust-invalid-");
    const storeFile = join(dir, "grants.json");

    for (const badTarget of ["shell:bash", "shell:node", "shell:python3", "shell:git *", "shell:python3 -c"]) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runTrust(
        ["add", badTarget, "--scope", "workspace", "--store", storeFile, "--local"],
        {
          stdout: (l) => out.push(l),
          stderr: (l) => err.push(l),
        },
      );
      expect(code).toBe(2);
      expect(err.join("\n")).toContain("Invalid trust target");
    }
  });

  test("add -> list -> revoke -> list round-trip persists cleanly", async () => {
    const dir = makeTempDir("rax-trust-rt-");
    const storeFile = join(dir, "grants.json");
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (l: string) => out.push(l),
      stderr: (l: string) => err.push(l),
    };

    const addCode = await runTrust(
      [
        "add",
        "shell:bun test",
        "--scope",
        "workspace",
        "--workspace",
        dir,
        "--ttl",
        "24h",
        "--max-calls",
        "25",
        "--store",
        storeFile,
        "--local",
        "--json",
      ],
      io,
    );
    expect(addCode).toBe(0);
    expect(err).toEqual([]);
    const created = JSON.parse(out.join("\n")) as { id: string; target: string; maxCalls: number };
    expect(created.target).toBe("shell:bun test");
    expect(created.maxCalls).toBe(25);

    out.length = 0;
    const listCode = await runTrust(
      ["list", "--scope", "workspace", "--store", storeFile, "--local", "--json"],
      io,
    );
    expect(listCode).toBe(0);
    const listed = JSON.parse(out.join("\n")) as { grants: Array<{ id: string }>; count: number };
    expect(listed.count).toBe(1);
    expect(listed.grants[0]?.id).toBe(created.id);

    out.length = 0;
    const revokeCode = await runTrust(
      ["revoke", created.id, "--reason", "done testing", "--store", storeFile, "--local", "--json"],
      io,
    );
    expect(revokeCode).toBe(0);
    const revoked = JSON.parse(out.join("\n")) as { id: string; revoked: boolean };
    expect(revoked.revoked).toBe(true);

    out.length = 0;
    const listAfterCode = await runTrust(
      ["list", "--scope", "workspace", "--store", storeFile, "--local", "--json"],
      io,
    );
    expect(listAfterCode).toBe(0);
    const listedAfter = JSON.parse(out.join("\n")) as { grants: unknown[]; count: number };
    expect(listedAfter.count).toBe(0);
  });

  test("routes to Cortex /api/ops when reachable with token and skips Cortex with --local", async () => {
    const calls: string[] = [];
    const fetchMock = (async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/api/ops")) {
        return new Response(JSON.stringify({ ops: [] }), { status: 200 });
      }
      if (url.endsWith("/api/ops/trust.list")) {
        return new Response(JSON.stringify({ grants: [{ id: "g1", target: "shell:bun test" }] }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const out: string[] = [];
    const code = await runTrust(["list", "--url", "http://127.0.0.1:4399"], {
      env: { CORTEX_TOKEN: "test-token" },
      fetchFn: fetchMock,
      stdout: (l) => out.push(l),
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(calls).toEqual([
      "http://127.0.0.1:4399/api/ops",
      "http://127.0.0.1:4399/api/ops/trust.list",
    ]);
    expect(out.join("\n")).toContain("shell:bun test");

    // With --local, zero network calls are made.
    calls.length = 0;
    const dir = makeTempDir("rax-trust-local-");
    const localCode = await runTrust(["list", "--local", "--store", join(dir, "grants.json")], {
      env: { CORTEX_TOKEN: "test-token" },
      fetchFn: fetchMock,
      stdout: () => {},
      stderr: () => {},
    });
    expect(localCode).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe("rax trust suggest — trace & ledger mining", () => {
  test("suggests recurring safe shell & MCP calls while excluding destructive, compound, and bare-interpreter commands", async () => {
    const dir = makeTempDir("rax-trust-suggest-");
    const traceFile = join(dir, "run-01.jsonl");
    const events = [
      // Safe recurring shell subcommands
      { kind: "approval-granted", toolName: "shell-execute", args: { command: "bun test apps/cli" } },
      { kind: "approval-granted", toolName: "shell-execute", args: { command: "bun test packages/core" } },
      { kind: "tool-invocation", toolName: "shell-execute", args: { command: "git status" } },
      { kind: "tool-invocation", toolName: "shell-execute", args: { command: "git status -sb" } },
      // Safe recurring MCP read tool
      { kind: "approval-granted", toolName: "docs/search", args: { query: "effects" } },
      { kind: "approval-granted", toolName: "docs/search", args: { query: "layers" } },
      // Unsafe / must NEVER be suggested:
      { kind: "approval-granted", toolName: "shell-execute", args: { command: "rm -rf /tmp/a" } },
      { kind: "approval-granted", toolName: "shell-execute", args: { command: "rm -rf /tmp/b" } },
      { kind: "approval-granted", toolName: "shell-execute", args: { command: "bun test && rm -rf /" } },
      { kind: "approval-granted", toolName: "shell-execute", args: { command: "bun test && rm -rf /" } },
      { kind: "approval-granted", toolName: "shell-execute", args: { command: "bash" } },
      { kind: "approval-granted", toolName: "shell-execute", args: { command: "bash" } },
      { kind: "approval-granted", toolName: "shell-execute", args: { command: "python3 -c 'print(1)'" } },
      { kind: "approval-granted", toolName: "shell-execute", args: { command: "python3 -c 'print(2)'" } },
      {
        kind: "approval-granted",
        toolName: "github/delete_repo",
        args: { repo: "foo" },
        annotations: { destructiveHint: true },
      },
      {
        kind: "approval-granted",
        toolName: "github/delete_repo",
        args: { repo: "bar" },
        annotations: { destructiveHint: true },
      },
    ];
    writeFileSync(traceFile, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    const suggestions = mineTrustSuggestions({ tracePaths: [traceFile], minCount: 2, limit: 10 });
    const targets = suggestions.map((s) => s.target);

    expect(targets).toContain("shell:bun test");
    expect(targets).toContain("shell:git status");
    expect(targets).toContain("mcp:docs:search");

    // Must never suggest destructive, compound, or bare-interpreter commands
    expect(targets.some((t) => t.includes("rm"))).toBe(false);
    expect(targets.some((t) => t.includes("bash"))).toBe(false);
    expect(targets.some((t) => t.includes("python3"))).toBe(false);
    expect(targets.some((t) => t.includes("delete_repo"))).toBe(false);

    // CLI output works with --json
    const out: string[] = [];
    const code = await runTrust(["suggest", "--trace", traceFile, "--json"], {
      stdout: (l) => out.push(l),
      stderr: () => {},
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join("\n")) as {
      suggestions: Array<{ target: string; command: string }>;
      count: number;
    };
    expect(parsed.count).toBe(3);
    expect(parsed.suggestions[0]?.command).toContain("rax trust add");
  });
});
