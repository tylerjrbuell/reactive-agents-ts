import { describe, expect, test } from "bun:test";
import { applyPromptSnapshot, type SnapshotDeps, type SnapshotSession } from "./prompt-snapshot-apply.js";
import type { PromptSnapshot } from "./prompt-snapshot.js";

function rig(start: Record<string, unknown>, opts: { confirm?: boolean; bound?: string; fail?: string } = {}) {
  let cfg = start;
  const log: string[] = [];
  const undos: Array<{ key: string; label: string; run: () => void | Promise<void> }> = [];
  const confirms: string[] = [];
  const deps: SnapshotDeps = {
    session: (): SnapshotSession => ({ id: "s1", cfg, ...(opts.bound ? { boundTo: opts.bound } : {}) }),
    replaceConfig: async (_id, c) => void ((cfg = c), log.push("replace")),
    confirm: async (r) => (confirms.push(`${r.title} | ${r.message}`), opts.confirm ?? true),
    notify: {
      info: (t, m) => void log.push(`info:${t}${m ? ` | ${m}` : ""}`),
      error: (t, m) => void log.push(`error:${t}${m ? ` | ${m}` : ""}`),
      withUndo: (key, t, _m, label, run) => void (log.push(`note:${t}`), undos.push({ key, label, run })),
    },
    start: {
      loop: async (_id, s) => {
        if (opts.fail) throw new Error(opts.fail);
        log.push(`loop:${s.scheduleKind}:${s.spec}:${s.prompt}`);
        return { id: "sched1" };
      },
      goal: async (_id, s) => {
        if (opts.fail) throw new Error(opts.fail);
        log.push(`goal:${s.objective}:${JSON.stringify(s.budget ?? {})}`);
      },
      stopLoop: async (_id, sid) => void log.push(`stop:${sid}`),
      cancelGoal: async () => void log.push("cancel"),
    },
  };
  return { deps, log, undos, confirms, cfg: () => cfg };
}

const SAVED: PromptSnapshot = { config: { provider: "ollama", model: "qwen3:4b", tools: ["git"], maxIterations: 6 } };

describe("config round trip", () => {
  test("save, change config, apply: config is exactly the saved one; Undo restores the changed one", async () => {
    const changed = { provider: "anthropic", model: "x", terminalTools: true };
    const r = rig(changed);
    const out = await applyPromptSnapshot({ name: "Review", snapshot: SAVED }, "text", r.deps);
    expect(out.insertText).toBe(true);
    expect(r.cfg()).toEqual(SAVED.config!);
    expect(r.confirms[0]).toContain("Review");
    expect(r.log).toContain("note:Applied configuration from Review");
    await r.undos[0]!.run();
    expect(r.cfg()).toEqual(changed);
  });

  test("declining the confirmation leaves the config alone", async () => {
    const r = rig({ provider: "anthropic" }, { confirm: false });
    await applyPromptSnapshot({ name: "P", snapshot: SAVED }, "t", r.deps);
    expect(r.cfg()).toEqual({ provider: "anthropic" });
  });

  test("a prompt without a snapshot changes nothing; an identical config is not rewritten", async () => {
    const r = rig({ a: 1 });
    expect(await applyPromptSnapshot({ name: "P" }, "t", r.deps)).toEqual({ insertText: true });
    const same = rig(SAVED.config!);
    await applyPromptSnapshot({ name: "P", snapshot: SAVED }, "t", same.deps);
    expect(same.log).toEqual([]);
  });
});

describe("bound agent chats", () => {
  test("the config is refused with a message naming the agent; the text still inserts", async () => {
    const r = rig({ boundAgent: { agentId: "a", name: "Reviewer" }, model: "m" }, { bound: "Reviewer" });
    const out = await applyPromptSnapshot({ name: "P", snapshot: SAVED }, "t", r.deps);
    expect(out.insertText).toBe(true);
    expect(r.log.some((l) => l.startsWith("info:") && l.includes("Reviewer"))).toBe(true);
    expect(r.log).not.toContain("replace");
  });
});

describe("loop and goal start through the existing paths", () => {
  test("a loop shows what will run, needs a click, starts the schedule and Undo stops it; the text is not inserted", async () => {
    const r = rig({});
    const snap: PromptSnapshot = { runAs: { kind: "loop", scheduleKind: "loop", spec: "5m" } };
    const out = await applyPromptSnapshot({ name: "Poll", snapshot: snap }, "check the queue", r.deps);
    expect(out.insertText).toBe(false);
    expect(r.confirms[0]).toContain("every 5m");
    expect(r.confirms[0]).toContain("check the queue");
    expect(r.log).toContain("loop:loop:5m:check the queue");
    expect(r.undos[0]!.label).toBe("Stop loop");
    await r.undos[0]!.run();
    expect(r.log).toContain("stop:sched1");
  });

  test("a goal uses the prompt text as the objective with the saved budget; Undo cancels it", async () => {
    const r = rig({});
    const snap: PromptSnapshot = { runAs: { kind: "goal", budget: { maxSegments: 3 } } };
    const out = await applyPromptSnapshot({ name: "G", snapshot: snap }, "ship v2", r.deps);
    expect(out.insertText).toBe(false);
    expect(r.log).toContain('goal:ship v2:{"maxSegments":3}');
    await r.undos[0]!.run();
    expect(r.log).toContain("cancel");
  });

  test("declining inserts the text as a plain message and starts nothing; a server refusal (cap) is shown and inserts the text", async () => {
    const no = rig({}, { confirm: false });
    const snap: PromptSnapshot = { runAs: { kind: "loop", scheduleKind: "loop", spec: "5m" } };
    expect((await applyPromptSnapshot({ name: "P", snapshot: snap }, "t", no.deps)).insertText).toBe(true);
    expect(no.log).toEqual([]);
    const capped = rig({}, { fail: "session already has 3 active schedules" });
    expect((await applyPromptSnapshot({ name: "P", snapshot: snap }, "t", capped.deps)).insertText).toBe(true);
    expect(capped.log.some((l) => l.includes("3 active schedules"))).toBe(true);
  });

  test("config and run-as together: config applies first, each with its own note", async () => {
    const r = rig({ model: "old" });
    const snap: PromptSnapshot = { config: { model: "new" }, runAs: { kind: "loop", scheduleKind: "cron", spec: "0 9 * * 1" } };
    await applyPromptSnapshot({ name: "P", snapshot: snap }, "weekly", r.deps);
    expect(r.cfg()).toEqual({ model: "new" });
    expect(r.undos.map((u) => u.key)).toEqual(["prompt-snapshot-config", "prompt-snapshot-run"]);
  });
});
