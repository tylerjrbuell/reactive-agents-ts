// The agent-as-process contract (`rax run`, issue #299 E2): exit codes,
// signals, stdin task, `--events jsonl` and `--agent <file>`. The spawn tests
// run a real child `rax` process on the keyless test provider and send it
// real signals; every child is killed in teardown.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Subprocess } from "bun";
import {
  EXIT_CODES,
  attachProcessContract,
  exitCodeFor,
  type RunControls,
  type TerminalStreamEvent,
} from "../src/process-contract.js";

const CLI_ENTRY = resolve(import.meta.dir, "../src/index.ts");
const FIXTURES = resolve(import.meta.dir, "fixtures/agents");
const AGENT_SPEC = join(FIXTURES, "test-helper.agent.json");
const AGENT_CONFIG = join(FIXTURES, "test-helper.config.json");

// Each child cold-starts `bun src/index.ts` (the workspace from src): seconds
// under full-suite load. Same budget as run-command.test.ts.
const CHILD_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = CHILD_TIMEOUT_MS + 30_000;

// ─── Unit: exit codes from the typed result ──────────────────────────────────

const completed = (fields: Partial<Extract<TerminalStreamEvent, { _tag: "StreamCompleted" }>>): TerminalStreamEvent => ({
  _tag: "StreamCompleted",
  output: "",
  metadata: { duration: 1, cost: 0, tokensUsed: 0, stepsCount: 1 },
  ...fields,
});

describe("exitCodeFor", () => {
  it("maps the outcome, never the output text", () => {
    expect(exitCodeFor(completed({ success: true, outcome: "success", output: "failed" }))).toBe(0);
    expect(exitCodeFor(completed({ success: false, outcome: "failed", output: "all good" }))).toBe(1);
    expect(exitCodeFor(completed({ success: false, outcome: "partial" }))).toBe(1);
    expect(exitCodeFor(completed({ success: false, outcome: "abstained" }))).toBe(3);
  });

  it("a paused durable run exits 4: neither completed nor failed", () => {
    expect(EXIT_CODES.paused).toBe(4);
    expect(exitCodeFor(completed({ success: false, status: "awaiting-approval" }))).toBe(4);
    expect(exitCodeFor(completed({ success: false, status: "awaiting-interaction" }))).toBe(4);
  });

  it("treats an error, a cancel and a missing end as failed", () => {
    expect(exitCodeFor({ _tag: "StreamError", cause: "boom" })).toBe(1);
    expect(exitCodeFor({ _tag: "StreamCancelled", reason: "x", iterationsCompleted: 0 })).toBe(1);
    expect(exitCodeFor(undefined)).toBe(1);
  });

  it("a signal hard stop wins over the event", () => {
    expect(exitCodeFor(completed({ success: true, outcome: "success" }), 143)).toBe(143);
    expect(exitCodeFor(undefined, 130)).toBe(130);
  });

  it("an older StreamCompleted without outcome reads success", () => {
    expect(exitCodeFor(completed({}))).toBe(0);
    expect(exitCodeFor(completed({ success: false }))).toBe(1);
  });
});

// ─── Unit: signal mapping ────────────────────────────────────────────────────

function fakeHandle() {
  const calls: string[] = [];
  const handle: RunControls = {
    pause: () => void calls.push("pause"),
    resume: () => void calls.push("resume"),
    stop: () => void calls.push("stop"),
    terminate: () => void calls.push("terminate"),
    status: () => "running",
    inspect: () => undefined,
  };
  return { handle, calls };
}

describe("attachProcessContract", () => {
  const setup = (platform: NodeJS.Platform = "linux") => {
    const { handle, calls } = fakeHandle();
    const source = new EventEmitter();
    const lines: string[] = [];
    const exits: number[] = [];
    const contract = attachProcessContract(handle, source, {
      stderr: (l) => lines.push(l),
      forceExit: (c) => exits.push(c),
      forceExitAfterMs: 10,
      platform,
    });
    return { calls, source, lines, exits, contract };
  };

  it("SIGTERM stops gracefully; a second SIGTERM terminates with 143", () => {
    const t = setup();
    t.source.emit("SIGTERM");
    expect(t.calls).toEqual(["stop"]);
    expect(t.contract.hardStopCode()).toBeUndefined();
    t.source.emit("SIGTERM");
    expect(t.calls).toEqual(["stop", "terminate"]);
    expect(t.contract.hardStopCode()).toBe(EXIT_CODES.sigterm);
    t.contract.dispose();
  });

  it("SIGINT terminates with 130; a further signal exits at once", () => {
    const t = setup();
    t.source.emit("SIGINT");
    expect(t.calls).toEqual(["terminate"]);
    expect(t.contract.hardStopCode()).toBe(EXIT_CODES.sigint);
    t.source.emit("SIGINT");
    expect(t.exits).toEqual([130]);
    t.contract.dispose();
  });

  it("a hard stop that does not end the run exits after the grace period", async () => {
    const t = setup();
    t.source.emit("SIGINT");
    await new Promise((r) => setTimeout(r, 30));
    expect(t.exits).toEqual([130]);
    t.contract.dispose();
  });

  it("SIGTSTP / SIGCONT pause and resume; SIGUSR2 prints a JSON snapshot", () => {
    const t = setup();
    t.source.emit("SIGTSTP");
    t.source.emit("SIGCONT");
    t.source.emit("SIGUSR2");
    expect(t.calls).toEqual(["pause", "resume"]);
    expect(JSON.parse(t.lines.at(-1) ?? "")).toEqual({ status: "running", inspection: null });
    t.contract.dispose();
  });

  it("skips the POSIX-only signals on Windows and removes every listener on dispose", () => {
    const t = setup("win32");
    expect(t.source.listenerCount("SIGTSTP")).toBe(0);
    expect(t.source.listenerCount("SIGTERM")).toBe(1);
    t.contract.dispose();
    expect(t.source.listenerCount("SIGTERM")).toBe(0);
    expect(t.source.listenerCount("SIGINT")).toBe(0);
  });
});

// ─── Spawn: a real child rax process ─────────────────────────────────────────

interface Child {
  readonly proc: Subprocess<"pipe", "pipe", "pipe">;
  /** Resolves when stdout has a line matching `pattern`. */
  readonly waitForLine: (pattern: RegExp) => Promise<void>;
  /** Waits for exit; returns the code and both pipes. */
  readonly finish: () => Promise<{ code: number | null; out: string; err: string }>;
}

const children = new Set<Subprocess>();
let scratch = "";
let slowScenario = "";
let slowToolScenario = "";
let threeTurnScenario = "";

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "rax-process-contract-"));
  // One slow model turn: the run is still in its first LLM call when the test signals it.
  slowScenario = join(scratch, "slow.json");
  writeFileSync(slowScenario, JSON.stringify([{ text: "slow answer", delayMs: 8000 }]));
  // One slow tool call. A graceful stop cuts an in-flight model call at once
  // but waits for a running tool, so the stop stays pending for ~10 s; only
  // terminate cuts the tool.
  slowToolScenario = join(scratch, "slow-tool.json");
  writeFileSync(
    slowToolScenario,
    JSON.stringify([{ toolCall: { name: "shell-execute", args: { command: "sleep 10" } } }, { text: "slept" }]),
  );
  // Three iterations (two tool calls, then the answer), ~2.4 s in all.
  threeTurnScenario = join(scratch, "three.json");
  writeFileSync(
    threeTurnScenario,
    JSON.stringify([
      { toolCall: { name: "recall", args: { key: "a", content: "1" } }, delayMs: 800 },
      { toolCall: { name: "recall", args: { key: "b", content: "2" } }, delayMs: 800 },
      { text: "The answer is 4.", delayMs: 800 },
    ]),
  );
});

afterEach(() => {
  for (const proc of children) if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  children.clear();
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function spawnRax(args: readonly string[], stdin?: string): Child {
  const proc = Bun.spawn(["bun", CLI_ENTRY, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: CHILD_TIMEOUT_MS,
    // Durable runs (if any) and memory stay out of the real home directory.
    env: { ...process.env, HOME: scratch, NO_COLOR: "1" },
  });
  if (stdin !== undefined) proc.stdin.write(stdin);
  void proc.stdin.end();
  children.add(proc);

  let out = "";
  const waiters: Array<{ pattern: RegExp; resolve: () => void }> = [];
  const outDone = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      out += decoder.decode(chunk, { stream: true });
      for (const w of [...waiters]) {
        if (w.pattern.test(out)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve();
        }
      }
    }
  })();
  const errText = new Response(proc.stderr).text();

  return {
    proc,
    waitForLine: (pattern) =>
      pattern.test(out)
        ? Promise.resolve()
        : new Promise<void>((resolveWait, reject) => {
            waiters.push({ pattern, resolve: resolveWait });
            void proc.exited.then(() => {
              if (!pattern.test(out)) reject(new Error(`child exited before ${pattern}; stdout:\n${out}`));
            });
          }),
    finish: async () => {
      const code = await proc.exited;
      await outDone;
      return { code, out, err: await errText };
    },
  };
}

const parseLines = (out: string): Array<{ _tag: string } & Record<string, unknown>> =>
  out
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { _tag: string } & Record<string, unknown>);

describe("rax run --agent: exit codes", () => {
  it("exits 0 on completion, answer alone on stdout (Agent Spec file)", async () => {
    const r = await spawnRax(["run", "--agent", AGENT_SPEC, "What is 2+2?"]).finish();
    expect({ code: r.code, err: r.code === 0 ? "" : r.err }).toEqual({ code: 0, err: "" });
    expect(r.out.trim()).toBe("Test response.");
    expect(r.err).toContain("Metrics");
  }, TEST_TIMEOUT_MS);

  it("reads the task from piped stdin (plain AgentConfig file)", async () => {
    const r = await spawnRax(["run", "--agent", AGENT_CONFIG, "--quiet"], "What is 2+2?\n").finish();
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("Test response.");
  }, TEST_TIMEOUT_MS);

  it("exits 2 naming the code tool the file needs", async () => {
    const r = await spawnRax(["run", "--agent", join(FIXTURES, "needs-code-tool.agent.json"), "ship it"]).finish();
    expect(r.code).toBe(EXIT_CODES.usage);
    expect(r.err).toContain("publish_release");
    expect(r.out).toBe("");
  }, TEST_TIMEOUT_MS);

  it("exits 2 on a Flow-root file with the typed reason", async () => {
    const r = await spawnRax(["run", "--agent", join(FIXTURES, "flow-root.agent.json"), "go"]).finish();
    expect(r.code).toBe(EXIT_CODES.usage);
    expect(r.err).toContain("unsupported-component");
  }, TEST_TIMEOUT_MS);

  it("exits 4 when a durable run pauses for approval, naming the rax attach command", async () => {
    const gated = join(scratch, "gated.json");
    writeFileSync(
      gated,
      JSON.stringify([{ toolCall: { name: "recall", args: { key: "a", content: "1" } } }, { text: "done" }]),
    );
    const r = await spawnRax([
      "run",
      "--agent",
      join(FIXTURES, "approval-gated.config.json"),
      "--tools",
      "--test-scenario",
      gated,
      "remember a",
    ]).finish();
    expect({ code: r.code, err: r.code === EXIT_CODES.paused ? "" : r.err }).toEqual({
      code: EXIT_CODES.paused,
      err: "",
    });
    expect(r.err).toMatch(/Run paused \(awaiting-approval\)\. Resume it with: rax attach \S+/);
    expect(r.out).toBe("");
  }, TEST_TIMEOUT_MS);

  it("exits 2 on a missing file, an unknown flag, and no task", async () => {
    const missing = await spawnRax(["run", "--agent", join(FIXTURES, "nope.json"), "go"]).finish();
    expect(missing.code).toBe(EXIT_CODES.usage);
    const unknown = await spawnRax(["run", "go", "--provider", "test", "--bogus"]).finish();
    expect(unknown.code).toBe(EXIT_CODES.usage);
    const noTask = await spawnRax(["run", "--agent", AGENT_SPEC]).finish();
    expect(noTask.code).toBe(EXIT_CODES.usage);
  }, TEST_TIMEOUT_MS);
});

describe("rax run --agent: --events jsonl", () => {
  it("every stdout line is a JSON stream event ending in StreamCompleted", async () => {
    const r = await spawnRax(["run", "--agent", AGENT_SPEC, "What is 2+2?", "--events", "jsonl"]).finish();
    expect(r.code).toBe(0);
    const events = parseLines(r.out);
    expect(events.length).toBeGreaterThan(2);
    expect(events.some((e) => e._tag === "PhaseStarted")).toBe(true);
    const last = events.at(-1);
    expect(last?._tag).toBe("StreamCompleted");
    expect(last?.["output"]).toBe("Test response.");
  }, TEST_TIMEOUT_MS);
});

describe("rax run --agent: signals", () => {
  const slowRun = () =>
    spawnRax(["run", "--agent", AGENT_SPEC, "hi", "--test-scenario", slowScenario, "--events", "jsonl"]);

  it("SIGTERM stops gracefully: the run ends with its own result and outcome code", async () => {
    const child = slowRun();
    await child.waitForLine(/"phase":"think"/);
    child.proc.kill("SIGTERM");
    const r = await child.finish();
    expect(r.err).toContain("stopping gracefully");
    // Graceful: stop cuts the in-flight model call and the run still reports a typed result.
    const last = parseLines(r.out).at(-1);
    expect(last?._tag).toBe("StreamCompleted");
    expect(r.code).toBe(exitCodeFor(last as TerminalStreamEvent));
  }, TEST_TIMEOUT_MS);

  it("a second SIGTERM terminates with 143", async () => {
    // The first SIGTERM must still be stopping when the second lands. A stop
    // ends a model call in milliseconds, so signal during a slow tool instead:
    // stop waits for the tool, terminate does not.
    const child = spawnRax([
      "run",
      "--agent",
      AGENT_SPEC,
      "hi",
      "--terminal",
      "--allow-command",
      "sleep",
      "--workspace",
      scratch,
      "--test-scenario",
      slowToolScenario,
      "--events",
      "jsonl",
    ]);
    await child.waitForLine(/"_tag":"ToolCallStarted"/);
    child.proc.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    child.proc.kill("SIGTERM");
    const r = await child.finish();
    expect(r.code).toBe(EXIT_CODES.sigterm);
    expect(parseLines(r.out).at(-1)?._tag).toBe("StreamCancelled");
  }, TEST_TIMEOUT_MS);

  it("SIGINT terminates with 130", async () => {
    const child = slowRun();
    await child.waitForLine(/"phase":"think"/);
    child.proc.kill("SIGINT");
    const r = await child.finish();
    expect(r.code).toBe(EXIT_CODES.sigint);
  }, TEST_TIMEOUT_MS);

  it("SIGTSTP pauses (SIGUSR2 snapshot says paused), SIGCONT resumes to completion", async () => {
    const child = spawnRax([
      "run",
      "--agent",
      AGENT_SPEC,
      "hi",
      "--tools",
      "--test-scenario",
      threeTurnScenario,
      "--events",
      "jsonl",
    ]);
    await child.waitForLine(/"_tag":"IterationProgress"/);
    child.proc.kill("SIGTSTP");
    // Paused at the next iteration boundary: well inside one 800 ms turn.
    await new Promise((r) => setTimeout(r, 2000));
    child.proc.kill("SIGUSR2");
    await new Promise((r) => setTimeout(r, 1500));
    child.proc.kill("SIGCONT");
    const r = await child.finish();
    expect(r.code).toBe(0);
    const snapshot = r.err
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as { status: string; inspection: { status: string } | null });
    expect(snapshot.at(-1)?.status).toBe("paused");
    expect(parseLines(r.out).at(-1)?.["output"]).toBe("The answer is 4.");
  }, TEST_TIMEOUT_MS);
});

// ─── outputSchema in the agent file (issue #303) ─────────────────────────────

describe("rax run --agent: outputSchema", () => {
  const schemaAgent = (): string => {
    const path = join(scratch, "schema.config.json");
    writeFileSync(
      path,
      JSON.stringify({
        name: "rax-schema-helper",
        provider: "test",
        model: "test-model",
        execution: { maxIterations: 5 },
        outputSchema: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      }),
    );
    return path;
  };
  const scenario = (text: string): string => {
    const path = join(scratch, `schema-${text.length}.scenario.json`);
    writeFileSync(path, JSON.stringify([{ text }]));
    return path;
  };

  it("prints the schema-valid value as JSON on stdout, exit 0", async () => {
    const r = await spawnRax(["run", "--agent", schemaAgent(), "Where?", "--quiet", "--test-scenario", scenario('{"city":"Oslo"}')]).finish();
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ city: "Oslo" });
  }, TEST_TIMEOUT_MS);

  it("--events jsonl: StreamCompleted carries object", async () => {
    const r = await spawnRax(["run", "--agent", schemaAgent(), "Where?", "--events", "jsonl", "--test-scenario", scenario('{"city":"Oslo"}')]).finish();
    expect(r.code).toBe(0);
    expect(parseLines(r.out).at(-1)?.["object"]).toEqual({ city: "Oslo" });
  }, TEST_TIMEOUT_MS);

  it("an answer outside the schema exits 1 with objectError, never prose on stdout", async () => {
    const prose = scenario("Paris is lovely, no JSON here");
    const quiet = await spawnRax(["run", "--agent", schemaAgent(), "Where?", "--quiet", "--test-scenario", prose]).finish();
    expect(quiet.code).toBe(1);
    expect(quiet.out.trim()).toBe("");
    expect(quiet.err).toContain("outputSchema");
    const events = await spawnRax(["run", "--agent", schemaAgent(), "Where?", "--events", "jsonl", "--test-scenario", prose]).finish();
    expect(events.code).toBe(1);
    const last = parseLines(events.out).at(-1);
    expect(last?.["object"]).toBeUndefined();
    expect(typeof last?.["objectError"]).toBe("string");
  }, TEST_TIMEOUT_MS);
});
