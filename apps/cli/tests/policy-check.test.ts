import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { makeTrustGrantStore } from "@reactive-agents/core";
import { evaluatePolicyCheck, runPolicy } from "../src/commands/policy.js";
import { runTrust } from "../src/commands/trust.js";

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

describe("rax policy check — 7-step ToolPolicyGate lattice", () => {
  test("Safe Floor triggers on inline eval and cannot be overridden by a TrustGrant", async () => {
    const workspace = makeTempDir("rax-policy-ws-");
    const store = await Effect.runPromise(makeTrustGrantStore());
    await Effect.runPromise(
      store.upsert({
        scope: "workspace",
        scopeOwnerId: "cli",
        workspaceRoot: workspace,
        target: "tool:shell-execute",
      }),
    );

    const res = await evaluatePolicyCheck({
      toolName: "shell-execute",
      args: { command: "python3 -c 'import os; os.system(\"id\")'" },
      posture: "auto",
      workspaceRoot: workspace,
      trustGrantStore: store,
    });

    expect(res.safeFloor).toBe(true);
    expect(res.decidingLayer).toBe("Safe Floor");
    expect(res.outcome).toBe("pause");
    expect(res.pauseReasonKind).toBe("destructive");
  });

  test("Safe Floor triggers on secret file writes (.env)", async () => {
    const workspace = makeTempDir("rax-policy-ws-");
    const res = await evaluatePolicyCheck({
      toolName: "file-write",
      args: { path: ".env", content: "SECRET=1" },
      posture: "auto",
      workspaceRoot: workspace,
    });

    expect(res.safeFloor).toBe(true);
    expect(res.decidingLayer).toBe("Safe Floor");
    expect(res.outcome).toBe("pause");
  });

  test("Explicit Deny beats Active Allow TrustGrant and Posture Default", async () => {
    const workspace = makeTempDir("rax-policy-ws-");
    const store = await Effect.runPromise(makeTrustGrantStore());
    await Effect.runPromise(
      store.upsert({
        scope: "workspace",
        scopeOwnerId: "cli",
        workspaceRoot: workspace,
        target: "tool:file-write",
      }),
    );

    const res = await evaluatePolicyCheck({
      toolName: "file-write",
      args: { path: "src/app.ts", content: "export const x = 1;" },
      posture: "auto",
      workspaceRoot: workspace,
      denyRules: ["file-write"],
      trustGrantStore: store,
    });

    expect(res.outcome).toBe("deny");
    expect(res.decidingLayer).toBe("Explicit Deny");
    expect(res.matchedRule).toBe("file-write");
  });

  test("Explicit Ask beats Active Allow TrustGrant", async () => {
    const workspace = makeTempDir("rax-policy-ws-");
    const store = await Effect.runPromise(makeTrustGrantStore());
    await Effect.runPromise(
      store.upsert({
        scope: "workspace",
        scopeOwnerId: "cli",
        workspaceRoot: workspace,
        target: "tool:file-read",
      }),
    );

    const res = await evaluatePolicyCheck({
      toolName: "file-read",
      args: { path: "README.md" },
      posture: "auto",
      workspaceRoot: workspace,
      askRules: ["file-read"],
      trustGrantStore: store,
    });

    expect(res.outcome).toBe("pause");
    expect(res.decidingLayer).toBe("Explicit Ask");
    expect(res.escalatesTo).toBe("Human DecisionGate");
  });

  test("Active Allow TrustGrant authorizes shell argv prefix `bun test` but rejects compound bypass `bun test && rm -rf /` and prefix smuggling `bun test_evil`", async () => {
    const workspace = makeTempDir("rax-policy-ws-");
    const store = await Effect.runPromise(makeTrustGrantStore());
    await Effect.runPromise(
      store.upsert({
        scope: "workspace",
        scopeOwnerId: "cli",
        workspaceRoot: workspace,
        target: "shell:bun test",
      }),
    );

    // Exact argv prefix match -> allowed by Active Allow (TrustGrant)
    const okRes = await evaluatePolicyCheck({
      toolName: "shell-execute",
      args: { command: "bun test apps/cli" },
      posture: "auto",
      workspaceRoot: workspace,
      trustGrantStore: store,
    });
    expect(okRes.outcome).toBe("execute");
    expect(okRes.decidingLayer).toBe("Active Allow (TrustGrant)");
    expect(okRes.matchedGrant?.target).toBe("shell:bun test");
    expect(okRes.shell?.argvPrefix).toBe("bun test");

    // Compound bypass -> must NOT be allowed by `shell:bun test`
    const bypassRes = await evaluatePolicyCheck({
      toolName: "shell-execute",
      args: { command: "bun test && rm -rf /" },
      posture: "auto",
      workspaceRoot: workspace,
      trustGrantStore: store,
    });
    expect(bypassRes.outcome).not.toBe("execute");
    expect(bypassRes.matchedGrant).toBeUndefined();
    expect(bypassRes.effect).toBe("destructive");

    // Prefix smuggling (`bun test_evil`) -> must NOT match `shell:bun test`
    const smuggleRes = await evaluatePolicyCheck({
      toolName: "shell-execute",
      args: { command: "bun test_evil" },
      posture: "auto",
      workspaceRoot: workspace,
      trustGrantStore: store,
    });
    expect(smuggleRes.outcome).toBe("pause");
    expect(smuggleRes.matchedGrant).toBeUndefined();
  });

  test("Posture Default and answer-for-me Judge layers", async () => {
    const workspace = makeTempDir("rax-policy-ws-");

    const roWrite = await evaluatePolicyCheck({
      toolName: "file-write",
      args: { path: "src/a.ts", content: "hi" },
      posture: "read-only",
      workspaceRoot: workspace,
    });
    expect(roWrite.outcome).toBe("deny");
    expect(roWrite.decidingLayer).toBe("Posture Default");
    expect(roWrite.effect).toBe("write");

    const askWrite = await evaluatePolicyCheck({
      toolName: "file-write",
      args: { path: "src/a.ts", content: "hi" },
      posture: "require-approval",
      workspaceRoot: workspace,
    });
    expect(askWrite.outcome).toBe("pause");
    expect(askWrite.decidingLayer).toBe("Posture Default");
    expect(askWrite.escalatesTo).toBe("Human DecisionGate");
    expect(askWrite.pauseReasonKind).toBe("write");

    const autoWrite = await evaluatePolicyCheck({
      toolName: "file-write",
      args: { path: "src/a.ts", content: "hi" },
      posture: "auto",
      workspaceRoot: workspace,
    });
    expect(autoWrite.outcome).toBe("execute");
    expect(autoWrite.decidingLayer).toBe("Posture Default");

    const judgeShell = await evaluatePolicyCheck({
      toolName: "shell-execute",
      args: { command: "bun test" },
      posture: "answer-for-me",
      workspaceRoot: workspace,
    });
    expect(judgeShell.outcome).toBe("pause");
    expect(judgeShell.decidingLayer).toBe("answer-for-me Judge");
    expect(judgeShell.escalatesTo).toBe("Human DecisionGate");
  });

  test("MCP unannotated, untrusted readOnlyHint, and read-only-server trustMode", async () => {
    const workspace = makeTempDir("rax-policy-ws-");

    const unannotated = await evaluatePolicyCheck({
      toolName: "docs/search",
      args: { query: "trust grants" },
      posture: "auto",
      workspaceRoot: workspace,
    });
    expect(unannotated.outcome).toBe("pause");
    expect(unannotated.category).toBe("mcp");
    expect(unannotated.pauseReasonKind).toBe("mcp-unannotated");

    const untrustedHint = await evaluatePolicyCheck({
      toolName: "docs/search",
      args: { query: "trust grants" },
      posture: "auto",
      workspaceRoot: workspace,
      annotations: { readOnlyHint: true },
      mcpTrustMode: "ask",
    });
    expect(untrustedHint.outcome).toBe("pause");
    expect(untrustedHint.pauseReasonKind).toBe("mcp-untrusted-readonly-hint");

    const readOnlyServer = await evaluatePolicyCheck({
      toolName: "docs/search",
      args: { query: "trust grants" },
      posture: "auto",
      workspaceRoot: workspace,
      mcpTrustMode: "read-only-server",
    });
    expect(readOnlyServer.outcome).toBe("execute");
    expect(readOnlyServer.effect).toBe("read");
    expect(readOnlyServer.decidingLayer).toBe("Posture Default");
  });

  test("CLI runPolicy integrates with local trust store and supports --json output", async () => {
    const dir = makeTempDir("rax-policy-cli-");
    const storeFile = join(dir, "grants.json");
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    };

    const addCode = await runTrust(
      ["add", "shell:bun test", "--scope", "workspace", "--workspace", dir, "--store", storeFile, "--local"],
      io,
    );
    expect(addCode).toBe(0);

    out.length = 0;
    const checkCode = await runPolicy(
      [
        "check",
        "shell-execute",
        "--args",
        '{"command":"bun test"}',
        "--posture",
        "auto",
        "--workspace",
        dir,
        "--store",
        storeFile,
        "--json",
      ],
      io,
    );
    expect(checkCode).toBe(0);
    expect(err).toEqual([]);
    const parsed = JSON.parse(out.join("\n")) as {
      outcome: string;
      decidingLayer: string;
      matchedGrant?: { target: string };
    };
    expect(parsed.outcome).toBe("execute");
    expect(parsed.decidingLayer).toBe("Active Allow (TrustGrant)");
    expect(parsed.matchedGrant?.target).toBe("shell:bun test");
  });
});
