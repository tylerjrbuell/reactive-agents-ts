import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Exit, Layer, Scope } from "effect";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventBus,
  EventBusLive,
  type BackgroundProcessCompletedEvent,
  type BackgroundProcessStartedEvent,
} from "@reactive-agents/core";
import {
  BackgroundProcessService,
  BackgroundProcessServiceLive,
  createManageProcessesHandler,
  createManageProcessesTool,
  makeBackgroundProcessService,
  shellExecuteHandler,
  shellExecuteToolFor,
  startBackgroundShell,
  type BackgroundProcessServiceApi,
} from "../src/index.js";
import { readOnlyShellConfig, scopedShellConfig } from "../src/skills/scoped-shell.js";
import { backgroundShellResult } from "../src/skills/shell-background.js";
import type { ShellAuditEntry, ShellExecuteConfig } from "../src/skills/shell-execution.js";

const waitFor = async (predicate: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
};

describe("BackgroundProcessService", () => {
  test("start returns immediately and transitions to completed with tail and durationMs", async () => {
    const completed: BackgroundProcessCompletedEvent[] = [];
    const started: BackgroundProcessStartedEvent[] = [];

    const program = Effect.scoped(
      Effect.gen(function* () {
        const bus = yield* EventBus;
        yield* bus.on("BackgroundProcessStarted", (ev) =>
          Effect.sync(() => {
            started.push(ev);
          }),
        );
        yield* bus.on("BackgroundProcessCompleted", (ev) =>
          Effect.sync(() => {
            completed.push(ev);
          }),
        );

        const svc = yield* BackgroundProcessService;
        const t0 = Date.now();
        const res = yield* svc.start({
          command: "echo start; sleep 0.15; echo done",
          label: "echo-job",
          taskId: "task-1",
        });
        const elapsedStart = Date.now() - t0;

        expect(res.status).toBe("running");
        expect(res.processId.length).toBeGreaterThan(0);
        expect(res.pid).toBeGreaterThan(0);
        expect(res.label).toBe("echo-job");
        expect(elapsedStart).toBeLessThan(120);

        yield* Effect.promise(() => waitFor(() => completed.length === 1));

        const list = yield* svc.list("task-1");
        const snap = list.find((p) => p.processId === res.processId);
        expect(snap).toBeDefined();
        expect(snap?.status).toBe("completed");
        expect(snap?.exitCode).toBe(0);
        expect(snap?.durationMs).toBeGreaterThanOrEqual(0);
        expect(snap?.tail).toContain("start");
        expect(snap?.tail).toContain("done");

        const out = yield* svc.getOutput(res.processId, 10);
        expect(out?.status).toBe("completed");
        expect(out?.lines.join("\n")).toContain("done");

        expect(started.length).toBe(1);
        expect(started[0]?.processId).toBe(res.processId);
        expect(completed[0]?.status).toBe("completed");
        expect(completed[0]?.exitCode).toBe(0);
      }),
    ).pipe(
      Effect.provide(BackgroundProcessServiceLive.pipe(Layer.provideMerge(EventBusLive))),
    );

    await Effect.runPromise(program);
  });

  test("records failed status and exitCode for non-zero exit and captures stderr", async () => {
    const events: BackgroundProcessCompletedEvent[] = [];
    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({
          onExit: (ev) => {
            events.push(ev);
          },
        }).pipe(Scope.extend(scope)),
      );

      const started = await Effect.runPromise(
        svc.start({
          command: "echo boom 1>&2; exit 7",
          taskId: "task-fail",
        }),
      );

      await waitFor(() => events.length === 1);
      expect(events[0]?.processId).toBe(started.processId);
      expect(events[0]?.status).toBe("failed");
      expect(events[0]?.exitCode).toBe(7);
      expect(events[0]?.tail).toContain("boom");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  test("bounded ring buffer caps lines and bytes", async () => {
    const events: BackgroundProcessCompletedEvent[] = [];
    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({
          maxLines: 50,
          maxBytes: 2048,
          onExit: (ev) => {
            events.push(ev);
          },
        }).pipe(Scope.extend(scope)),
      );

      const started = await Effect.runPromise(
        svc.start({
          command: "i=1; while [ $i -le 300 ]; do echo line-$i-01234567890123456789; i=$((i+1)); done",
        }),
      );

      await waitFor(() => events.length === 1);
      const out = await Effect.runPromise(svc.getOutput(started.processId, 500));
      expect(out).toBeDefined();
      expect(out!.lines.length).toBeLessThanOrEqual(50);
      expect(out!.truncated).toBe(true);
      expect(out!.tail.length).toBeLessThanOrEqual(2048);
      expect(out!.tail).toContain("line-300");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  test("stop(processId) terminates a long-running process cleanly", async () => {
    const events: BackgroundProcessCompletedEvent[] = [];
    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({
          killGraceMs: 200,
          onExit: (ev) => {
            events.push(ev);
          },
        }).pipe(Scope.extend(scope)),
      );

      const started = await Effect.runPromise(
        svc.start({ command: "sleep 30", label: "sleeper" }),
      );
      expect(started.status).toBe("running");

      const stopRes = await Effect.runPromise(svc.stop(started.processId));
      expect(stopRes.stopped).toBe(true);
      expect(stopRes.status).toBe("stopped");

      await waitFor(() => events.length === 1);
      expect(events[0]?.status).toBe("stopped");

      const list = await Effect.runPromise(svc.list());
      const snap = list.find((p) => p.processId === started.processId);
      expect(snap?.status).toBe("stopped");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  test("timeoutMs kills process and marks status timed_out", async () => {
    const events: BackgroundProcessCompletedEvent[] = [];
    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({
          killGraceMs: 150,
          onExit: (ev) => {
            events.push(ev);
          },
        }).pipe(Scope.extend(scope)),
      );

      await Effect.runPromise(
        svc.start({ command: "sleep 30", timeoutMs: 120 }),
      );

      await waitFor(() => events.length === 1);
      expect(events[0]?.status).toBe("timed_out");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  test("manage-processes tool supports list, output, stop without await polling", async () => {
    const def = createManageProcessesTool();
    expect(def.name).toBe("manage-processes");
    const actionParam = def.parameters.find((p) => p.name === "action");
    expect(actionParam?.enum).toEqual(["list", "output", "stop"]);

    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({ killGraceMs: 150 }).pipe(Scope.extend(scope)),
      );
      const handler = createManageProcessesHandler({
        list: () => svc.list(),
        output: (processId, tailLines) => svc.getOutput(processId, tailLines),
        stop: (processId) => svc.stop(processId),
      });

      const started = await Effect.runPromise(
        svc.start({ command: "echo hello-bg; sleep 10", label: "bg-1" }),
      );

      const listRes = (await Effect.runPromise(handler({ action: "list" }))) as {
        processes: Array<{ processId: string; status: string }>;
      };
      expect(listRes.processes.some((p) => p.processId === started.processId)).toBe(true);

      await waitFor(async () => {
        const out = await Effect.runPromise(svc.getOutput(started.processId, 10));
        return out?.tail.includes("hello-bg") ?? false;
      });

      const outRes = (await Effect.runPromise(
        handler({ action: "output", processId: started.processId, tailLines: 20 }),
      )) as { processId: string; tail: string };
      expect(outRes.processId).toBe(started.processId);
      expect(outRes.tail).toContain("hello-bg");

      const stopRes = (await Effect.runPromise(
        handler({ action: "stop", processId: started.processId }),
      )) as { stopped: boolean; status: string };
      expect(stopRes.stopped).toBe(true);
      expect(stopRes.status).toBe("stopped");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });

  test("shell-execute definition exposes additive background, label, and isDaemon params", () => {
    const def = shellExecuteToolFor();
    const names = def.parameters.map((p) => p.name);
    expect(names).toContain("command");
    expect(names).toContain("background");
    expect(names).toContain("label");
    expect(names).toContain("isDaemon");
    expect(def.parameters.find((p) => p.name === "background")?.required).toBe(false);
    expect(def.parameters.find((p) => p.name === "label")?.required).toBe(false);
    expect(def.parameters.find((p) => p.name === "isDaemon")?.required).toBe(false);
  });

  test("shell-execute default (background: false) blocks normally; background: true returns processId immediately", async () => {
    const blocking = (await Effect.runPromise(
      shellExecuteHandler()({ command: "echo sync-ok" }),
    )) as { executed: boolean; output: string; exitCode: number };
    expect(blocking.executed).toBe(true);
    expect(blocking.output).toContain("sync-ok");
    expect(blocking.exitCode).toBe(0);

    const events: BackgroundProcessCompletedEvent[] = [];
    const scope = await Effect.runPromise(Scope.make());
    try {
      const svc = await Effect.runPromise(
        makeBackgroundProcessService({
          killGraceMs: 150,
          onExit: (ev) => {
            events.push(ev);
          },
        }).pipe(Scope.extend(scope)),
      );

      const t0 = Date.now();
      const bg = (await Effect.runPromise(
        shellExecuteHandler({
          backgroundProcessService: svc,
          additionalCommands: ["sleep"],
        })({
          command: "echo bg-ok; sleep 0.15",
          background: true,
          label: "my-bg",
          isDaemon: false,
        }),
      )) as { processId: string; status: string; message: string };
      const elapsed = Date.now() - t0;

      expect(bg.status).toBe("running");
      expect(typeof bg.processId).toBe("string");
      expect(bg.message).toContain("manage-processes");
      expect(elapsed).toBeLessThan(120);

      await waitFor(() => events.length === 1);
      expect(events[0]?.processId).toBe(bg.processId);
      expect(events[0]?.status).toBe("completed");
      expect(events[0]?.tail).toContain("bg-ok");
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
    }
  });
});

// `shell-execute` with `background: true` either starts a real background process
// in the foreground command's environment or fails and says why. It never runs
// the command in the foreground (QA round 5: a background command ran for 30 s,
// was killed, and the model reported it as started).
describe("shell-execute background: true", () => {
  type Shell = {
    readonly executed?: boolean;
    readonly success?: boolean;
    readonly error?: string;
    readonly output?: string;
    readonly processId?: string;
    readonly status?: string;
    readonly message?: string;
    readonly dockerSandboxed?: boolean;
  };
  const FAKE_KEY = "sk-fake-background-shell-test";
  const DUMP_ENV = `awk 'BEGIN{for (k in ENVIRON) print k "=" ENVIRON[k]}'`;

  const dirs: string[] = [];
  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "ra-bg-shell-"));
    dirs.push(dir);
    return dir;
  };
  let scope: Scope.CloseableScope;
  let svc: BackgroundProcessServiceApi;
  let savedKey: string | undefined;

  beforeEach(async () => {
    savedKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = FAKE_KEY;
    scope = await Effect.runPromise(Scope.make());
    svc = await Effect.runPromise(makeBackgroundProcessService({ killGraceMs: 150 }).pipe(Scope.extend(scope)));
  });
  afterEach(async () => {
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
    await Effect.runPromise(Scope.close(scope, Exit.void));
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const call = (config: ShellExecuteConfig, args: Record<string, unknown>): Promise<Shell> =>
    Effect.runPromise(shellExecuteHandler(config)(args)) as Promise<Shell>;
  /** Wait for the process to end and return its output lines. */
  const finished = async (processId: string | undefined): Promise<readonly string[]> => {
    if (processId === undefined) throw new Error("no process was started");
    await waitFor(async () => (await Effect.runPromise(svc.getOutput(processId)))?.status !== "running");
    return (await Effect.runPromise(svc.getOutput(processId)))?.lines ?? [];
  };
  const parseEnv = (lines: readonly string[]): Record<string, string> =>
    Object.fromEntries(
      lines.filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );

  test("the command cannot read a provider key of the host process", async () => {
    const r = await call(
      { backgroundProcessService: svc, cwd: tempDir() },
      { command: `awk 'BEGIN{print "key=[" ENVIRON["OPENAI_API_KEY"] "]"}'`, background: true },
    );
    expect(await finished(r.processId)).toEqual(["key=[]"]);
  });

  test("a direct start() caller inherits the host environment unless inheritEnv is false", async () => {
    const command = 'echo "key=[$OPENAI_API_KEY] own=[$OWN]"';
    const env = { PATH: "/usr/bin:/bin", OWN: "1" };
    const byDefault = await Effect.runPromise(svc.start({ command, env }));
    expect(await finished(byDefault.processId)).toEqual([`key=[${FAKE_KEY}] own=[1]`]);
    const closed = await Effect.runPromise(svc.start({ command, env, inheritEnv: false }));
    expect(await finished(closed.processId)).toEqual(["key=[] own=[1]"]);
    const noEnv = await Effect.runPromise(svc.start({ command, inheritEnv: false }));
    expect(await finished(noEnv.processId)).toEqual(["key=[] own=[]"]);
  });

  test.each([
    ["default shell", {}],
    ["inherited git config", { inheritGitConfig: true }],
    ["read-only git", { inheritGitConfig: true, gitReadOnly: true }],
    ["granted gh and extra env", { additionalCommands: ["gh"], env: { RUN_TOKEN: "t", LD_PRELOAD: "x" } }],
  ] as const)("the environment equals the foreground one: %s", async (_name, extra) => {
    const cwd = tempDir();
    const fg = await call({ cwd, ...extra }, { command: DUMP_ENV });
    const bg = await call({ cwd, ...extra, backgroundProcessService: svc }, { command: DUMP_ENV, background: true });
    // Only the per-call scratch directories differ: compare them by shape.
    const normal = (lines: readonly string[]) =>
      Object.fromEntries(
        Object.entries(parseEnv(lines)).map(([k, v]) => [k, v.replace(/(rax-shell-(?:home|git)-)[A-Za-z0-9]+/, "$1X")]),
      );
    const expected = normal((fg.output ?? "").split("\n"));
    expect(expected.HOME).toContain("rax-shell-home-X");
    expect("GIT_CONFIG_GLOBAL" in expected).toBe("inheritGitConfig" in extra);
    expect("GIT_CONFIG_COUNT" in expected).toBe("gitReadOnly" in extra);
    expect(normal(await finished(bg.processId))).toEqual(expected);
  });

  test("read-only git does not run the repository's fsmonitor command", async () => {
    const repo = tempDir();
    const marker = join(tempDir(), "fsmonitor-ran");
    const git = (...args: string[]) => expect(spawnSync("git", args, { cwd: repo }).status).toBe(0);
    git("init", "-q");
    git("config", "core.fsmonitor", `touch ${marker}; false`);
    // Control: without the read-only environment git does run it.
    git("status");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    const config = scopedShellConfig(["git"], { cwd: repo, allowUnsafeCwd: true, backgroundProcessService: svc });
    const r = await call(config, { command: "git status", background: true });
    expect((await finished(r.processId)).join("\n")).toContain("branch");
    expect(existsSync(marker)).toBe(false);
  });

  test("the read-only shell runs no repository hook or fsmonitor command, foreground or background", async () => {
    const repo = tempDir();
    const markers = tempDir();
    const tracked = join(repo, "tracked.txt");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args: string[]) => expect(spawnSync("git", args, { cwd: repo, env }).status).toBe(0);
    // A changed mtime makes the next `git status` rewrite the index, which runs post-index-change.
    let mtime = 1_000_000_000;
    const staleIndex = () => utimesSync(tracked, ++mtime, mtime);

    git("init", "-q");
    writeFileSync(tracked, "content\n");
    git("add", "tracked.txt");
    writeFileSync(join(repo, ".git", "hooks", "post-index-change"), `#!/bin/sh\ntouch ${join(markers, "hook")}\n`, {
      mode: 0o755,
    });
    git("config", "core.fsmonitor", `touch ${join(markers, "fsmonitor")}; false`);

    // Control: plain git in this repository runs both.
    staleIndex();
    git("status");
    expect(readdirSync(markers).sort()).toEqual(["fsmonitor", "hook"]);
    for (const name of readdirSync(markers)) rmSync(join(markers, name));

    // readOnlyShellConfig drops the service, so this shell refuses background commands. Second
    // safeguard: a caller that adds one to the resolved config still gets the protection.
    const config: ShellExecuteConfig = {
      ...readOnlyShellConfig({ cwd: repo, allowUnsafeCwd: true }),
      backgroundProcessService: svc,
    };
    const command = "git status --short --branch";

    staleIndex();
    const foreground = await call(config, { command });
    expect(foreground.output).toContain("A  tracked.txt");
    expect({ mode: "foreground", ran: readdirSync(markers) }).toEqual({ mode: "foreground", ran: [] });

    staleIndex();
    const background = await call(config, { command, background: true });
    expect(await finished(background.processId)).toEqual((foreground.output ?? "").trimEnd().split("\n"));
    expect({ mode: "background", ran: readdirSync(markers) }).toEqual({ mode: "background", ran: [] });
  });

  test("the scratch HOME and git files are removed after exit and after stop", async () => {
    const config: ShellExecuteConfig = {
      cwd: tempDir(),
      inheritGitConfig: true,
      gitReadOnly: true,
      additionalCommands: ["sleep"],
      backgroundProcessService: svc,
    };
    const scratch = (lines: readonly string[]): string[] => {
      const env = parseEnv(lines);
      return [env.HOME ?? "", env.GIT_CONFIG_GLOBAL ?? ""];
    };

    const exits = await call(config, { command: DUMP_ENV, background: true });
    const afterExit = scratch(await finished(exits.processId));
    expect(afterExit.every((p) => p.startsWith(tmpdir()))).toBe(true);
    expect(afterExit.map((p) => existsSync(p))).toEqual([false, false]);

    const runs = await call(config, { command: `${DUMP_ENV} && sleep 30`, background: true });
    const processId = runs.processId ?? "";
    await waitFor(async () => {
      const out = await Effect.runPromise(svc.getOutput(processId));
      return scratch(out?.lines ?? []).every((p) => p !== "");
    });
    const whileRunning = scratch((await Effect.runPromise(svc.getOutput(processId)))?.lines ?? []);
    expect(whileRunning.map((p) => existsSync(p))).toEqual([true, true]);
    await Effect.runPromise(svc.stop(processId));
    expect(whileRunning.map((p) => existsSync(p))).toEqual([false, false]);
  });

  test("without a background process service the call fails and the command does not run", async () => {
    const cwd = tempDir();
    const audit: ShellAuditEntry[] = [];
    const config: ShellExecuteConfig = { cwd, onAudit: (e) => audit.push(e) };
    const r = await call(config, { command: "echo ran > marker.txt", background: true });
    expect(existsSync(join(cwd, "marker.txt"))).toBe(false);
    expect(r.executed).toBe(false);
    expect(r.success).toBe(false);
    expect(r.error).toContain("no background process support");
    expect(r.error).toContain("without background");
    expect(audit.map((e) => e.allowed)).toEqual([false]);
    // Control: the same command does write in the foreground.
    await call(config, { command: "echo ran > marker.txt" });
    expect(existsSync(join(cwd, "marker.txt"))).toBe(true);
  });

  test("the read-only shell refuses a background command and names that rule", async () => {
    const audit: ShellAuditEntry[] = [];
    const config = readOnlyShellConfig({
      cwd: tempDir(),
      onAudit: (e) => audit.push(e),
      backgroundProcessService: svc,
    });
    const r = await call(config, { command: "echo hi", background: true });
    expect(r).toMatchObject({ executed: false, success: false });
    expect(r.output).toBeUndefined();
    expect(await Effect.runPromise(svc.list())).toEqual([]);
    expect(audit.map((e) => e.allowed)).toEqual([false]);
    expect(r.error).toContain("the read-only shell does not run background commands");
    expect(r.error).toContain("without background");
    expect(r.error).not.toContain("background process support");
    // Control: the same command runs in the foreground.
    expect((await call(config, { command: "echo hi" })).output).toContain("hi");
  });

  test("policy checks come first: a refused command reports its policy error", async () => {
    const r = await call({ cwd: tempDir() }, { command: "sudo ls", background: true });
    expect(r.executed).toBe(false);
    expect(r.error).toContain("sudo");
    expect(r.error).not.toContain("background process support");
  });

  // Docker runs are synchronous, and starting the command on the host instead would drop the isolation.
  test.each([
    ["sandbox: docker", { sandbox: "docker" }, "echo hi"],
    ["dockerEscalation", { dockerEscalation: { enabled: true }, additionalCommands: ["node"] }, "node -e 1"],
  ] as const)("a command that runs in Docker is refused, not run in the foreground: %s", async (_name, extra, command) => {
    const r = await call({ cwd: tempDir(), backgroundProcessService: svc, ...extra }, { command, background: true });
    expect(r.executed).toBe(false);
    expect(r.success).toBe(false);
    expect(r.error).toContain("Docker");
    expect(r.error).toContain("without background");
    expect(await Effect.runPromise(svc.list())).toEqual([]);
  });

  test("a process that cannot be spawned is a failure, not a running process, and leaves no files", async () => {
    // The scratch directories go to the OS temp dir; a private one makes a leak visible.
    const scratch = tempDir();
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    try {
      // The spawn throws: the handler fails with the cause.
      const notADirectory = join(tempDir(), "file");
      writeFileSync(notADirectory, "");
      const failed = await Effect.runPromise(
        Effect.flip(
          shellExecuteHandler({ cwd: notADirectory, allowUnsafeCwd: true, backgroundProcessService: svc })({
            command: "echo hi",
            background: true,
          }),
        ),
      );
      expect(failed.message).toContain("ENOTDIR");

      // The spawn reports an error event: the service answers with pid 0.
      const started = await Effect.runPromise(
        startBackgroundShell(svc, {
          command: "echo hi",
          cwd: join(scratch, "missing"),
          path: "/usr/bin:/bin",
          homeInCwd: false,
          granted: [],
        }),
      );
      const r = backgroundShellResult(started);
      expect(r).toMatchObject({ executed: false, success: false });
      expect("error" in r ? r.error : "").toContain("could not be started");
      await finished(started.processId);
      expect(readdirSync(scratch).filter((name) => name.startsWith("rax-shell-"))).toEqual([]);
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
    }
  });

  test("the start message and tool texts promise no notification", async () => {
    const r = await call({ cwd: tempDir(), backgroundProcessService: svc }, { command: "echo hi", background: true });
    const param = shellExecuteToolFor().parameters.find((p) => p.name === "background");
    for (const text of [r.message, param?.description, createManageProcessesTool().description]) {
      expect(text).toContain("not notified");
      expect(text).not.toMatch(/automatically/i);
    }
    expect(r.message).toContain("manage-processes");
    expect(param?.description).toContain("manage-processes");
  });
});
