import { describe, it, expect, afterAll } from "bun:test";
import { ReactiveAgents, agentConfigToBuilder, type AgentConfig } from "@reactive-agents/runtime";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseRunArgs, runAgent } from "../src/commands/run.js";
import {
  NO_RUN_POLICY_FLAGS,
  makeCliApprover,
  resolveRunPolicy,
  type RunPolicy,
  type RunPolicyFlags,
} from "../src/run-policy.js";

const CLI_ENTRY = resolve(import.meta.dir, "../src/index.ts");
const CHILD_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = CHILD_TIMEOUT_MS + 30_000;

const scratch = mkdtempSync(join(tmpdir(), "rax-run-policy-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** An approver that must never be asked (the fail-closed cases). */
const neverAsk = makeCliApprover({
  interactive: false,
  ask: () => Promise.reject(new Error("asked off a terminal")),
});

const flags = (over: Partial<RunPolicyFlags>): RunPolicyFlags => ({ ...NO_RUN_POLICY_FLAGS, ...over });

/** Apply a resolved policy the way `rax run` does. */
const applyPolicy = (base: ReturnType<typeof ReactiveAgents.create>, policy: RunPolicy) => {
  let b = base;
  if (policy.tools) b = b.withTools(policy.tools);
  if (policy.approvalPolicy) b = b.withApprovalPolicy(policy.approvalPolicy);
  return b;
};

const fileOf = (extra: Partial<AgentConfig>): AgentConfig => ({
  name: "file-agent",
  provider: "test",
  ...extra,
});

describe("rax run flag parsing", () => {
  it("maps the workspace, terminal and approval flags", () => {
    const opts = parseRunArgs([
      "do it",
      "--workspace",
      scratch,
      "--workspace-context",
      "--terminal",
      "--allow-command",
      "gh",
      "--allow-command",
      "xargs",
      "--approve",
      "ask",
    ]);
    expect(opts.policy).toEqual({
      workspace: scratch,
      workspaceContext: true,
      terminal: true,
      allowCommands: ["gh", "xargs"],
      approve: "ask",
    });
    expect(opts.promptParts).toEqual(["do it"]);
  });

  it("leaves every policy flag off by default", () => {
    expect(parseRunArgs(["hi"]).policy).toEqual(NO_RUN_POLICY_FLAGS);
  });
});

describe("resolveRunPolicy", () => {
  it("adds nothing without flags: terminal stays off", () => {
    const policy = resolveRunPolicy(NO_RUN_POLICY_FLAGS, undefined, neverAsk);
    expect(policy).toEqual({ notices: [] });
    const config = applyPolicy(ReactiveAgents.create().withProvider("test"), policy).toConfig();
    expect(config.tools?.terminal).toBeUndefined();
    expect(config.approvalPolicy).toBeUndefined();
  });

  it("--terminal enables shell-execute and names it on stderr", () => {
    const policy = resolveRunPolicy(flags({ terminal: true }), undefined, neverAsk);
    expect(policy.tools).toEqual({ terminal: true });
    expect(policy.notices.join("\n")).toContain("shell-execute");
  });

  it("--allow-command extends the shell allowlist", () => {
    const policy = resolveRunPolicy(flags({ terminal: true, allowCommands: ["gh", "xargs"] }), undefined, neverAsk);
    expect(policy.tools).toEqual({ terminal: { additionalCommands: ["gh", "xargs"] } });
    expect(policy.notices.join("\n")).toContain("gh, xargs");
  });

  it("each flag equals the agent-file field it shadows", () => {
    const viaFlags = applyPolicy(
      ReactiveAgents.create().withName("file-agent").withProvider("test"),
      resolveRunPolicy(
        flags({
          workspace: scratch,
          workspaceContext: true,
          terminal: true,
          allowCommands: ["gh"],
          approve: "deny",
        }),
        undefined,
        neverAsk,
      ),
    ).toConfig();
    const viaFile = agentConfigToBuilder(
      fileOf({
        tools: { workspace: scratch, workspaceContext: true, terminal: { additionalCommands: ["gh"] } },
        approvalPolicy: { mode: "block" },
      }),
    );
    return viaFile.then((b) => {
      const fileConfig = b.toConfig();
      expect(viaFlags.tools?.workspace).toBe(fileConfig.tools?.workspace);
      expect(viaFlags.tools?.workspaceContext).toBe(fileConfig.tools?.workspaceContext);
      expect(viaFlags.tools?.terminal).toEqual(fileConfig.tools?.terminal);
      expect(viaFlags.approvalPolicy).toEqual(fileConfig.approvalPolicy);
    });
  });

  it("flags override the agent file's matching fields and keep the rest", async () => {
    const other = mkdtempSync(join(scratch, "file-ws-"));
    const file = fileOf({
      tools: { workspace: other, terminal: { timeoutMs: 5000, additionalCommands: ["gh"] } },
      approvalPolicy: { mode: "detach", tools: ["web-search"], commands: ["git push"] },
    });
    const policy = resolveRunPolicy(
      flags({ workspace: scratch, terminal: true, allowCommands: ["jq"], approve: "deny" }),
      file,
      neverAsk,
    );
    const config = applyPolicy(await agentConfigToBuilder(file), policy).toConfig();
    expect(config.tools?.workspace).toBe(scratch);
    expect(config.tools?.terminal).toEqual({ timeoutMs: 5000, additionalCommands: ["jq"] });
    expect(config.approvalPolicy).toEqual({ mode: "block", tools: ["web-search"], commands: ["git push"] });
  });

  it("--terminal keeps an agent file's own shell options", async () => {
    const file = fileOf({ tools: { terminal: { timeoutMs: 5000 } } });
    const policy = resolveRunPolicy(flags({ terminal: true }), file, neverAsk);
    const config = applyPolicy(await agentConfigToBuilder(file), policy).toConfig();
    expect(config.tools?.terminal).toEqual({ timeoutMs: 5000 });
  });

  it("--approve deny gates mutating tools with no decider (every gated call refused)", () => {
    const policy = resolveRunPolicy(flags({ approve: "deny" }), undefined, neverAsk);
    expect(policy.approvalPolicy).toEqual({ mode: "block" });
  });

  it("--approve ask decides in process with the CLI approver", () => {
    const policy = resolveRunPolicy(flags({ approve: "ask" }), undefined, neverAsk);
    expect(policy.approvalPolicy?.mode).toBe("block");
    expect(policy.approvalPolicy?.onApprove).toBe(neverAsk);
  });
});

describe("makeCliApprover", () => {
  const pending = { toolName: "file-write", args: { path: "a.txt", content: "x" }, iteration: 1 };

  it("fails closed without a terminal, without asking", async () => {
    const decision = await neverAsk(pending);
    expect(decision).toMatchObject({ approve: false });
  });

  it("approves on y and denies on anything else", async () => {
    const answers = ["y", "n", ""];
    const questions: string[] = [];
    const approver = makeCliApprover({
      interactive: true,
      ask: (q) => {
        questions.push(q);
        return Promise.resolve(answers.shift() ?? "");
      },
    });
    expect(await approver(pending)).toMatchObject({ approve: true });
    expect(await approver(pending)).toMatchObject({ approve: false });
    expect(await approver(pending)).toMatchObject({ approve: false });
    expect(questions[0]).toContain("file-write");
    expect(questions[0]).toContain("a.txt");
  });

  it("denies when the question fails or times out", async () => {
    const approver = makeCliApprover({ interactive: true, ask: () => Promise.reject(new Error("aborted")) });
    expect(await approver({ ...pending, timeoutMs: 10 })).toMatchObject({ approve: false });
  });
});

describe("rax run --help", () => {
  it("lists the new flags", async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
    try {
      await runAgent(["--help"]);
    } finally {
      console.log = original;
    }
    const help = lines.join("\n");
    for (const flag of ["--workspace <dir>", "--workspace-context", "--terminal", "--allow-command <cmd>", "--approve <mode>"]) {
      expect(help).toContain(flag);
    }
  });
});

describe("rax run approval end to end (piped, no TTY)", () => {
  /** Run a scripted file write inside a fresh workspace; returns stderr and the workspace. */
  const scriptedWrite = async (extra: readonly string[]): Promise<{ err: string; ws: string }> => {
    const ws = mkdtempSync(join(scratch, "ws-"));
    const scenario = join(ws, "..", `${ws.split("/").at(-1)}-scenario.json`);
    writeFileSync(
      scenario,
      JSON.stringify([
        { toolCall: { name: "file-write", args: { path: "out.txt", content: "hello" } } },
        { text: "Done." },
      ]),
    );
    const proc = Bun.spawn(
      [
        "bun",
        CLI_ENTRY,
        "run",
        "Write hello to out.txt",
        "--provider",
        "test",
        "--test-scenario",
        scenario,
        "--tools",
        "--workspace",
        ws,
        ...extra,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: CHILD_TIMEOUT_MS },
    );
    const [, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { err, ws };
  };

  it(
    "control: without --approve the scripted write lands in the workspace",
    async () => {
      const { ws } = await scriptedWrite([]);
      expect(existsSync(join(ws, "out.txt"))).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "--approve ask refuses the write when nobody can answer",
    async () => {
      const { err, ws } = await scriptedWrite(["--approve", "ask"]);
      expect(err).toContain("--approve ask");
      expect(existsSync(join(ws, "out.txt"))).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );
});
