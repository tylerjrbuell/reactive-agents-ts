import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classify,
  cmdlineMatches,
  liveRefusal,
  parsePidRecord,
  pidFileName,
  readRecords,
  realProbes,
  removeStackData,
  resolveRunDir,
  resolveStackData,
  stackDataDir,
  startProcess,
  statusRows,
  stopRecords,
  type PidRecord,
  type Probes,
} from "../dev-stack-lifecycle.js";
import { foregroundRefusal, parseFlags, runLifecycle } from "../dev-stack-cli.js";

const dirs: string[] = [];
const servers: Server[] = [];
const strays: number[] = [];
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "dev-stack-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const s of servers) s.close();
  for (const pid of strays) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const record = (over: Partial<PidRecord> = {}): PidRecord => ({
  pid: 4242,
  port: 4399,
  role: "server",
  stackPort: 4399,
  startedAt: "2026-11-17T00:00:00.000Z",
  cwd: "/x",
  argv: ["bun", "run", "/repo/server/index.ts"],
  ...over,
});

/** Listen on an ephemeral loopback port; returns the port. */
const listen = (): Promise<number> =>
  new Promise((done) => {
    const s = createServer();
    servers.push(s);
    s.listen(0, "127.0.0.1", () => done((s.address() as { port: number }).port));
  });

/** A free port: listen, read, close. */
const freePort = async (): Promise<number> => {
  const s = createServer();
  const port = await new Promise<number>((done) => s.listen(0, "127.0.0.1", () => done((s.address() as { port: number }).port)));
  await new Promise<void>((done) => s.close(() => done()));
  return port;
};

/** Dummy "stack child": spawns a grandchild sleeper in its group and lingers. */
const dummyScript = (dir: string): string => {
  const file = join(dir, "dummy-child.js");
  writeFileSync(
    file,
    `const { spawn } = require("node:child_process");
const g = spawn("sleep", ["300"], { stdio: "ignore" });
require("node:fs").writeFileSync(process.argv[2], String(g.pid));
setInterval(() => {}, 1000);
`,
  );
  return file;
};

const alive = (pid: number): boolean => realProbes.isAlive(pid);
const until = async (fn: () => boolean, ms = 5000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return fn();
};

describe("pid record rules", () => {
  test("round trips a valid record and rejects malformed ones", () => {
    const r = record({ dbPath: "/x/.cortex/cortex.db" });
    expect(parsePidRecord(JSON.stringify(r))).toEqual(r);
    expect(parsePidRecord("not json")).toBeUndefined();
    expect(parsePidRecord(JSON.stringify({ ...r, pid: 1 }))).toBeUndefined();
    expect(parsePidRecord(JSON.stringify({ ...r, port: 70000 }))).toBeUndefined();
    expect(parsePidRecord(JSON.stringify({ ...r, role: "db" }))).toBeUndefined();
    expect(parsePidRecord(JSON.stringify({ ...r, argv: [] }))).toBeUndefined();
  });

  test("file names and run dir", () => {
    expect(pidFileName("server", 4399)).toBe("server-4399.pid");
    expect(resolveRunDir({}, "/repo")).toBe("/repo/.cortex-run");
    expect(resolveRunDir({ CORTEX_RUN_DIR: "/tmp/r" }, "/repo")).toBe("/tmp/r");
  });

  test("cmdline match ignores the executable but needs every other token", () => {
    const r = record();
    expect(cmdlineMatches(r, ["/usr/bin/bun", "run", "/repo/server/index.ts"])).toBe(true);
    expect(cmdlineMatches(r, ["vim", "notes.txt"])).toBe(false);
    expect(cmdlineMatches(r, [])).toBe(false);
  });

  test("classify: dead, reused (live pid, foreign command line) and alive", () => {
    const r = record();
    expect(classify(r, { isAlive: () => false, readCmdline: () => undefined })).toBe("dead");
    expect(classify(r, { isAlive: () => true, readCmdline: () => ["vim"] })).toBe("reused");
    expect(classify(r, { isAlive: () => true, readCmdline: () => undefined })).toBe("reused");
    expect(classify(r, { isAlive: () => true, readCmdline: () => ["bun", "run", "/repo/server/index.ts"] })).toBe("alive");
  });

  test("flag parsing", () => {
    expect(parseFlags(["--port", "4399", "--no-ui"])?.values.get("port")).toBe("4399");
    expect(parseFlags(["--bogus"])).toBeUndefined();
    expect(parseFlags(["--port"])).toBeUndefined();
  });
});

describe("lifecycle with a dummy child", () => {
  test("start writes a pid file; status sees it; stop kills the whole group and removes the file", async () => {
    const dir = scratch();
    const runDir = join(dir, "run");
    const gpidFile = join(dir, "grandchild.pid");
    const port = await freePort();
    const res = await startProcess({
      role: "server",
      port,
      stackPort: port,
      argv: [process.execPath, dummyScript(dir), gpidFile],
      cwd: dir,
      env: process.env,
      runDir,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    strays.push(res.record.pid);
    expect(existsSync(join(runDir, `server-${port}.pid`))).toBe(true);
    expect(parsePidRecord(readFileSync(join(runDir, `server-${port}.pid`), "utf8"))?.pid).toBe(res.record.pid);
    expect(await until(() => existsSync(gpidFile))).toBe(true);
    const gpid = Number(readFileSync(gpidFile, "utf8"));
    strays.push(gpid);

    const rows = await statusRows(runDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ role: "server", pid: res.record.pid, state: "alive", port, listening: false });

    // A second start for the same port is refused while the first is alive.
    const again = await startProcess({ role: "server", port, stackPort: port, argv: res.record.argv, cwd: dir, env: process.env, runDir });
    expect(again.ok).toBe(false);

    const out = await stopRecords(runDir, { port, graceMs: 2000 });
    expect(out.map((o) => o.result)).toEqual(["stopped"]);
    expect(await until(() => !alive(res.record.pid) && !alive(gpid))).toBe(true);
    expect(existsSync(join(runDir, `server-${port}.pid`))).toBe(false);
  });

  test("start refuses a port a foreign listener holds, and leaves that listener alone", async () => {
    const dir = scratch();
    const runDir = join(dir, "run");
    const foreign = await listen();
    const res = await startProcess({
      role: "server",
      port: foreign,
      stackPort: foreign,
      argv: [process.execPath, dummyScript(dir), join(dir, "g.pid")],
      cwd: dir,
      env: process.env,
      runDir,
    });
    expect(res.ok).toBe(false);
    expect(readRecords(runDir).records).toHaveLength(0);
    expect(await realProbes.isListening(foreign)).toBe(true);
  });

  test("stop never signals a foreign process: no pid file, filtered port, or reused pid", async () => {
    const dir = scratch();
    const runDir = join(dir, "run");
    const foreign = spawn("sleep", ["300"], { stdio: "ignore", detached: true });
    foreign.unref();
    const fpid = foreign.pid as number;
    strays.push(fpid);

    // 1. No pid file at all: stop has nothing to do.
    expect(await stopRecords(runDir, {})).toEqual([]);
    expect(alive(fpid)).toBe(true);

    // 2. A pid file for another port is not touched by a filtered stop.
    const other = record({ pid: fpid, port: 4501, stackPort: 4501, argv: ["sleep", "300"] });
    await import("node:fs").then((fs) => {
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(join(runDir, pidFileName("server", 4501)), JSON.stringify(other));
    });
    expect(await stopRecords(runDir, { port: 4999 })).toEqual([]);
    expect(alive(fpid)).toBe(true);

    // 3. A pid file whose pid was recycled by a foreign process (command line differs): file is
    //    dropped, the process is not signalled.
    const reused = record({ pid: fpid, port: 4502, stackPort: 4502, argv: ["bun", "run", "/repo/server/index.ts"] });
    const file = join(runDir, pidFileName("server", 4502));
    writeFileSync(file, JSON.stringify(reused));
    const out = await stopRecords(runDir, { port: 4502, graceMs: 300 });
    expect(out.map((o) => o.result)).toEqual(["not-ours-removed"]);
    expect(existsSync(file)).toBe(false);
    expect(alive(fpid)).toBe(true);
  });

  test("a dead pid's stale file is removed by stop and replaced by start", async () => {
    const dir = scratch();
    const runDir = join(dir, "run");
    const port = await freePort();
    const gone = spawn("true", [], { stdio: "ignore" });
    await new Promise((r) => gone.once("exit", r));
    const stale = record({ pid: gone.pid as number, port, stackPort: port, argv: ["true"] });
    await import("node:fs").then((fs) => {
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(join(runDir, pidFileName("server", port)), JSON.stringify(stale));
    });
    expect((await stopRecords(runDir, { port })).map((o) => o.result)).toEqual(["stale-removed"]);

    await import("node:fs").then((fs) => fs.writeFileSync(join(runDir, pidFileName("server", port)), JSON.stringify(stale)));
    const res = await startProcess({
      role: "server",
      port,
      stackPort: port,
      argv: [process.execPath, dummyScript(dir), join(dir, "g.pid")],
      cwd: dir,
      env: process.env,
      runDir,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      strays.push(res.record.pid);
      expect((await stopRecords(runDir, { port, graceMs: 2000 })).map((o) => o.result)).toEqual(["stopped"]);
    }
  });
});

describe("start waits for the child to exec", () => {
  test("a child still showing the parent's command line is not returned as started (stop would call it not ours)", async () => {
    const dir = scratch();
    const runDir = join(dir, "run");
    const port = await freePort();
    const argv = [process.execPath, dummyScript(dir), join(dir, "p.pid")];
    let reads = 0;
    const probes: Probes = {
      isAlive: () => true,
      isListening: async () => false,
      // first reads: pre-exec (parent's line); later reads: the child's own argv
      readCmdline: () => (++reads <= 3 ? ["bun", "test"] : argv),
    };
    const res = await startProcess({ role: "server", port, stackPort: port, argv, cwd: dir, env: process.env, runDir }, probes);
    expect(res.ok).toBe(true);
    if (res.ok) {
      strays.push(res.record.pid);
      expect(reads).toBeGreaterThan(3);
      expect(classify(res.record, probes)).toBe("alive");
    }
  });
});

describe("stack data isolation", () => {
  const base = { env: {}, cwd: "/srv/cortex", runDir: "/run/x", flags: { cwd: undefined, live: false, isolated: false } } as const;

  test("plain default-port start keeps the live data dir, no warning", () => {
    expect(resolveStackData({ ...base, port: 4321 })).toEqual({ mode: "live" });
  });

  test("a non-default port gets a throwaway dir under the run dir", () => {
    const r = resolveStackData({ ...base, port: 4399 });
    expect(r.mode).toBe("isolated");
    expect(r.dataDir).toBe(stackDataDir("/run/x", 4399));
  });

  test("--isolated isolates even on the default port", () => {
    const r = resolveStackData({ ...base, port: 4321, flags: { cwd: undefined, live: false, isolated: true } });
    expect(r.mode).toBe("isolated");
  });

  test("--cwd and an outer REACTIVE_AGENTS_CORTEX_DIR stay explicit", () => {
    expect(resolveStackData({ ...base, port: 4399, flags: { cwd: "/s", live: false, isolated: false } })).toEqual({ mode: "cwd", dataDir: "/s/.cortex", traceDir: "/s/.cortex/traces" });
    expect(resolveStackData({ ...base, port: 4399, env: { REACTIVE_AGENTS_CORTEX_DIR: "/e" } })).toEqual({ mode: "env", dataDir: "/e", traceDir: "/e/traces" });
  });

  test("an isolated stack keeps its run traces under the throwaway data dir", () => {
    const r = resolveStackData({ ...base, port: 4399 });
    expect(r.traceDir).toBe(join(stackDataDir("/run/x", 4399), "traces"));
  });

  test("an outer CORTEX_TRACE_DIR wins; a live stack has no trace override", () => {
    expect(resolveStackData({ ...base, port: 4399, env: { CORTEX_TRACE_DIR: "/t" } }).traceDir).toBeUndefined();
    expect(resolveStackData({ ...base, port: 4321 }).traceDir).toBeUndefined();
  });

  test("--live on a non-default port warns, naming the live path", () => {
    const r = resolveStackData({ ...base, port: 4399, flags: { cwd: undefined, live: true, isolated: false }, home: "/home/u" });
    expect(r.mode).toBe("live");
    expect(r.dataDir).toBeUndefined();
    expect(r.warning).toContain("/home/u/.reactive-agents/cortex");
  });

  test("removeStackData deletes only the throwaway dir for that port", () => {
    const runDir = scratch();
    const d = stackDataDir(runDir, 4399);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "cortex.db"), "x");
    removeStackData(runDir, 4399);
    expect(existsSync(d)).toBe(false);
  });

  test("parseFlags accepts --live and --isolated", () => {
    const f = parseFlags(["--live", "--isolated"]);
    expect(f?.switches.has("live")).toBe(true);
    expect(f?.switches.has("isolated")).toBe(true);
  });
});

describe("live-data guard", () => {
  test("liveRefusal: default port or live data dir needs --live; a separate instance does not", () => {
    expect(liveRefusal(4321, "live", false)).toContain("--live");
    expect(liveRefusal(4321, "isolated", false)).toContain("--live");
    expect(liveRefusal(4399, "live", false)).toContain("--live");
    expect(liveRefusal(4321, "live", true)).toBeUndefined();
    expect(liveRefusal(4399, "isolated", false)).toBeUndefined();
    expect(liveRefusal(4399, "cwd", false)).toBeUndefined();
    expect(liveRefusal(4399, "env", false)).toBeUndefined();
  });

  test("a bare invocation (no subcommand) prints usage and exits 2, starting nothing", async () => {
    expect(await runLifecycle("", [], {})).toBe(2);
    expect(await runLifecycle("bogus", [], {})).toBe(2);
  });

  test("start on the default port without --live is refused (exit 1) before anything spawns", async () => {
    const runDir = scratch();
    const env = { CORTEX_RUN_DIR: runDir };
    expect(await runLifecycle("start", ["--no-ui"], env)).toBe(1);
    expect(await runLifecycle("start", ["--no-ui", "--port", "4321", "--isolated"], env)).toBe(1);
    expect(readRecords(runDir).records).toEqual([]);
  });

  test("the foreground run needs --live unless a data dir is set", () => {
    expect(foregroundRefusal([], {})).toContain("--live");
    expect(foregroundRefusal(["--live"], {})).toBeUndefined();
    expect(foregroundRefusal([], { REACTIVE_AGENTS_CORTEX_DIR: "/e" })).toBeUndefined();
    expect(foregroundRefusal(["--bogus"], {})).toBeDefined();
  });
});
