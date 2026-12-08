import { describe, it, expect } from "bun:test";
import { Effect, Exit } from "effect";
import {
  createManageAgentsTool,
  createManageAgentsHandler,
  parseManageAgentsArgs,
  backgroundNextStep,
  createSpawnAgentTool,
  createSpawnAgentsTool,
  subAgentResultForDisplay,
  type BackgroundSpawnResult,
  type ManageAgentsArgs,
} from "../src/index.js";

const parse = (input: unknown) => Effect.runPromiseExit(parseManageAgentsArgs(input));

describe("manage-agents schema", () => {
  it("defines one tool with the four actions", () => {
    const tool = createManageAgentsTool();
    expect(tool.name).toBe("manage-agents");
    const action = tool.parameters.find((p) => p.name === "action");
    expect(action?.required).toBe(true);
    expect(action?.enum).toEqual(["list", "steer", "stop", "await"]);
  });

  it("accepts list, steer, stop", async () => {
    expect(Exit.isSuccess(await parse({ action: "list" }))).toBe(true);
    expect(Exit.isSuccess(await parse({ action: "steer", id: "c1", message: "focus" }))).toBe(true);
    expect(Exit.isSuccess(await parse({ action: "stop", id: "c1", reason: "enough" }))).toBe(true);
  });

  it("rejects steer without message and an unknown action", async () => {
    expect(Exit.isFailure(await parse({ action: "steer", id: "c1" }))).toBe(true);
    expect(Exit.isFailure(await parse({ action: "steer", id: "c1", message: "" }))).toBe(true);
    expect(Exit.isFailure(await parse({ action: "kill", id: "c1" }))).toBe(true);
    expect(Exit.isFailure(await parse({}))).toBe(true);
  });

  it("await: default 60000, bounds 1..300000", async () => {
    const dflt = await Effect.runPromise(parseManageAgentsArgs({ action: "await" }));
    expect(dflt).toEqual({ action: "await", timeoutMs: 60_000 });
    const max = await Effect.runPromise(parseManageAgentsArgs({ action: "await", id: "c1", timeoutMs: 300_000 }));
    expect(max).toMatchObject({ timeoutMs: 300_000, id: "c1" });
    expect(Exit.isFailure(await parse({ action: "await", timeoutMs: 300_001 }))).toBe(true);
    expect(Exit.isFailure(await parse({ action: "await", timeoutMs: 0 }))).toBe(true);
    expect(Exit.isFailure(await parse({ action: "await", timeoutMs: -5 }))).toBe(true);
  });
});

describe("manage-agents handler injection", () => {
  it("validates then delegates validated args to the injected handler", async () => {
    const seen: ManageAgentsArgs[] = [];
    const handler = createManageAgentsHandler((args) => {
      seen.push(args);
      return Effect.succeed({ ok: true });
    });
    expect(await Effect.runPromise(handler({ action: "await" }))).toEqual({ ok: true });
    expect(seen).toEqual([{ action: "await", timeoutMs: 60_000 }]);
  });

  it("does not call the handler on invalid args", async () => {
    let called = 0;
    const handler = createManageAgentsHandler(() => {
      called++;
      return Effect.succeed(null);
    });
    const exit = await Effect.runPromiseExit(handler({ action: "steer" }));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(called).toBe(0);
  });

  it("surfaces handler errors", async () => {
    const handler = createManageAgentsHandler(() => Effect.fail(new Error("no such child")));
    expect(Exit.isFailure(await Effect.runPromiseExit(handler({ action: "stop", id: "x" })))).toBe(true);
  });
});

describe("background flag", () => {
  it("spawn-agent has an optional boolean background", () => {
    const p = createSpawnAgentTool().parameters.find((x) => x.name === "background");
    expect(p?.type).toBe("boolean");
    expect(p?.required).toBe(false);
    expect(p?.description).toContain("manage-agents");
  });

  it("each spawn-agents task item has background", () => {
    const tasks = createSpawnAgentsTool().parameters.find((x) => x.name === "tasks");
    expect(tasks?.items?.properties?.background).toMatchObject({ type: "boolean" });
    expect(tasks?.description).toContain("background?: boolean");
  });

  it("spawn-agents accepts a top-level optional boolean background", () => {
    const p = createSpawnAgentsTool().parameters.find((x) => x.name === "background");
    expect(p?.type).toBe("boolean");
    expect(p?.required).toBe(false);
    expect(p?.description).toContain("manage-agents");
  });

  it("tool descriptions tell the model to await before answering", () => {
    expect(createSpawnAgentTool().description).toContain("manage-agents await");
    expect(createSpawnAgentsTool().description).toContain("top-level `background: true`");
    expect(createManageAgentsTool().description).toContain("before you answer");
  });

  it("backgroundNextStep names the child id and the await call", () => {
    const next = backgroundNextStep("child-w-deadbeef");
    expect(next).toBe(
      'Running in the background. Call manage-agents with action "await" (id: child-w-deadbeef) before you answer; your answer must use its result.',
    );
  });
});

describe("display stripping keeps ids that belong to the model", () => {
  it("BackgroundSpawnResult.childId survives, alone and inside a batch", () => {
    const bg: BackgroundSpawnResult = {
      childId: "child-w-deadbeef",
      name: "w",
      status: "running",
      next: backgroundNextStep("child-w-deadbeef"),
    };
    expect(subAgentResultForDisplay(bg)).toEqual(bg);
    const batch = {
      results: [bg, { subAgentName: "b", success: true, summary: "s", tokensUsed: 1, childId: "child-b-cafe" }],
    };
    const text = JSON.stringify(subAgentResultForDisplay(batch));
    expect(text).toContain("child-w-deadbeef");
    expect(text).not.toContain("child-b-cafe");
  });

  it("manage-agents list output `id` fields pass through untouched", () => {
    const list = { agents: [{ id: "child-w-deadbeef", name: "w", status: "running", task: "t", elapsedMs: 5 }] };
    expect(subAgentResultForDisplay(list)).toBe(list);
  });

  it("blocking spawn result still hides childId", () => {
    const r = { subAgentName: "w", success: true, summary: "s", tokensUsed: 1, childId: "child-w-1" };
    expect(JSON.stringify(subAgentResultForDisplay(r))).not.toContain("child-w-1");
  });
});
