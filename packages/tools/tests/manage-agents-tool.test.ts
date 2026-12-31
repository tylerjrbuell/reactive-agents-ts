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
  isBackgroundSpawnResult,
  toParameterJsonSchema,
  todoTool,
  SPAWN_AGENT_TOOL_NAME,
  SPAWN_AGENTS_TOOL_NAME,
  MANAGE_AGENTS_TOOL_NAME,
  type BackgroundSpawnResult,
  type ManageAgentsArgs,
  type ToolDefinition,
} from "../src/index.js";

describe("delegation tool names", () => {
  it("exported constants pin the literals and match the factories", () => {
    expect(SPAWN_AGENT_TOOL_NAME).toBe("spawn-agent");
    expect(SPAWN_AGENTS_TOOL_NAME).toBe("spawn-agents");
    expect(MANAGE_AGENTS_TOOL_NAME).toBe("manage-agents");
    expect(createSpawnAgentTool().name).toBe(SPAWN_AGENT_TOOL_NAME);
    expect(createSpawnAgentsTool().name).toBe(SPAWN_AGENTS_TOOL_NAME);
    expect(createManageAgentsTool().name).toBe(MANAGE_AGENTS_TOOL_NAME);
  });
});

describe("isBackgroundSpawnResult", () => {
  it("accepts a background start", () => {
    expect(
      isBackgroundSpawnResult({ childId: "r.w-ab12", name: "w", status: "running", next: backgroundNextStep("r.w-ab12") }),
    ).toBe(true);
  });
  it("rejects a blocking result, even one carrying childId", () => {
    expect(
      isBackgroundSpawnResult({ subAgentName: "w", success: true, summary: "s", tokensUsed: 1, childId: "r.w-ab12" }),
    ).toBe(false);
  });
  it("rejects wrong status, missing next, and junk", () => {
    expect(isBackgroundSpawnResult({ childId: "x", name: "w", status: "done", next: "n" })).toBe(false);
    expect(isBackgroundSpawnResult({ childId: "x", name: "w", status: "running" })).toBe(false);
    expect(isBackgroundSpawnResult({ childId: 1, status: "running", next: "n" })).toBe(false);
    for (const junk of [null, undefined, "running", 42, [], {}]) {
      expect(isBackgroundSpawnResult(junk)).toBe(false);
    }
  });
});

const parse = (input: unknown) => Effect.runPromiseExit(parseManageAgentsArgs(input));

describe("manage-agents schema", () => {
  it("defines one control-only tool without exposing await to models", () => {
    const tool = createManageAgentsTool();
    expect(tool.name).toBe("manage-agents");
    const action = tool.parameters.find((p) => p.name === "action");
    expect(action?.required).toBe(true);
    expect(action?.enum).toEqual(["list", "steer", "continue", "stop"]);
    expect(tool.parameters.find((p) => p.name === "timeoutMs")).toBeUndefined();
    expect(tool.description).toContain("report back automatically");
    expect(tool.description.toLowerCase()).toContain("never poll or await");
    expect(tool.description).toContain('action: "continue"');
  });

  it("accepts list, steer, continue, stop", async () => {
    expect(Exit.isSuccess(await parse({ action: "list" }))).toBe(true);
    expect(Exit.isSuccess(await parse({ action: "steer", id: "c1", message: "focus" }))).toBe(true);
    expect(Exit.isSuccess(await parse({ action: "continue", id: "c1", message: "add charts" }))).toBe(true);
    expect(Exit.isSuccess(await parse({ action: "continue", id: "c1", message: "add charts", background: true }))).toBe(true);
    expect(Exit.isSuccess(await parse({ action: "stop", id: "c1", reason: "enough" }))).toBe(true);
  });

  it("rejects steer without message, continue without id/message, and an unknown action", async () => {
    expect(Exit.isFailure(await parse({ action: "steer", id: "c1" }))).toBe(true);
    expect(Exit.isFailure(await parse({ action: "steer", id: "c1", message: "" }))).toBe(true);
    expect(Exit.isFailure(await parse({ action: "continue", id: "c1" }))).toBe(true);
    expect(Exit.isFailure(await parse({ action: "continue", message: "follow up" }))).toBe(true);
    expect(Exit.isFailure(await parse({ action: "continue", id: "c1", message: "   " }))).toBe(true);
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
    expect(Exit.isFailure(await parse({ action: "await", timeoutMs: Number.NaN }))).toBe(true);
    expect(Exit.isFailure(await parse({ action: "await", timeoutMs: Number.POSITIVE_INFINITY }))).toBe(true);
  });

  it("defensively normalizes whitespace/casing in action/id/message and rejects blank steer messages", async () => {
    const awaitedAll = await Effect.runPromise(parseManageAgentsArgs({ action: " AWAIT ", id: "   " }));
    expect(awaitedAll).toEqual({ action: "await", timeoutMs: 60_000 });

    const trimmedId = await Effect.runPromise(parseManageAgentsArgs({ action: "Await", id: "  child-1  ", timeoutMs: 5_000 }));
    expect(trimmedId).toEqual({ action: "await", id: "child-1", timeoutMs: 5_000 });

    const waitAlias = await Effect.runPromise(parseManageAgentsArgs({ action: "wait", id: "child-1" }));
    expect(waitAlias).toEqual({ action: "await", id: "child-1", timeoutMs: 60_000 });

    const waitAliasNormalized = await Effect.runPromise(
      parseManageAgentsArgs({ action: " WAIT ", id: "  child-2  ", timeoutMs: 10_000 }),
    );
    expect(waitAliasNormalized).toEqual({ action: "await", id: "child-2", timeoutMs: 10_000 });

    const trimmedSteer = await Effect.runPromise(parseManageAgentsArgs({ action: " STEER ", id: " child-1 ", message: "  focus on ETF  " }));
    expect(trimmedSteer).toEqual({ action: "steer", id: "child-1", message: "focus on ETF" });

    const blankReasonStop = await Effect.runPromise(parseManageAgentsArgs({ action: "stop", id: " child-1 ", reason: "   " }));
    expect(blankReasonStop).toEqual({ action: "stop", id: "child-1" });

    // Whitespace-only steer message must be rejected, and non-object inputs fail cleanly.
    expect(Exit.isFailure(await parse({ action: "steer", id: "child-1", message: "   " }))).toBe(true);
    expect(Exit.isFailure(await parse(null))).toBe(true);
    expect(Exit.isFailure(await parse("list"))).toBe(true);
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
    expect(p?.description).toContain("report back automatically");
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
    expect(p?.description).toContain("reports back automatically");
  });

  it("tool descriptions tell the model background children report back automatically", () => {
    expect(createSpawnAgentTool().description).toContain("report back automatically");
    expect(createSpawnAgentsTool().description).toContain("top-level `background: true`");
    expect(createSpawnAgentsTool().description).toContain("report back automatically");
    expect(createManageAgentsTool().description).toContain("report back automatically");
  });

  it("backgroundNextStep names the child id and forbids polling/await", () => {
    const next = backgroundNextStep("child-w-deadbeef");
    expect(next).toContain("child-w-deadbeef");
    expect(next).toContain("report back automatically");
    expect(next).toContain("do NOT poll or await");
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

describe("built-in heavy tool schema compaction", () => {
  const wireChars = (def: ToolDefinition): number =>
    JSON.stringify({
      name: def.name,
      description: def.description,
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(def.parameters.map((p) => [p.name, toParameterJsonSchema(p)])),
        required: def.parameters.filter((p) => p.required).map((p) => p.name),
      },
    }).length;

  const paramShape = (def: ToolDefinition) =>
    def.parameters.map((p) => ({
      name: p.name,
      type: p.type,
      required: p.required,
      ...(p.enum !== undefined ? { enum: p.enum } : {}),
      ...(p.default !== undefined ? { default: p.default } : {}),
      ...(p.items !== undefined ? { itemsType: p.items.type } : {}),
    }));

  it("keeps combined wire chars >=35% below the 6,622-char baseline with per-tool ceilings", () => {
    const todoChars = wireChars(todoTool);
    const manageChars = wireChars(createManageAgentsTool());
    const spawnAgentsChars = wireChars(createSpawnAgentsTool());
    const spawnAgentChars = wireChars(createSpawnAgentTool());
    const combined = todoChars + manageChars + spawnAgentsChars + spawnAgentChars;

    expect(todoChars).toBeLessThanOrEqual(1_300);
    expect(manageChars).toBeLessThanOrEqual(1_000);
    expect(spawnAgentsChars).toBeLessThanOrEqual(1_050);
    expect(spawnAgentChars).toBeLessThanOrEqual(1_050);
    expect(combined).toBeLessThanOrEqual(Math.floor(6_622 * 0.65));
  });

  it("preserves every parameter name, type, enum, default, and required flag verbatim", () => {
    expect(paramShape(todoTool)).toEqual([
      {
        name: "action",
        type: "string",
        required: true,
        enum: ["add", "start", "done", "reopen", "edit", "remove", "clear", "patch", "list"],
      },
      { name: "items", type: "array", required: false },
      { name: "tools", type: "array", required: false, itemsType: "string" },
      { name: "id", type: "number", required: false },
      { name: "ids", type: "array", required: false, itemsType: "number" },
      { name: "text", type: "string", required: false },
      { name: "status", type: "string", required: false, enum: ["pending", "in_progress", "completed"] },
      { name: "ops", type: "string", required: false },
    ]);

    expect(paramShape(createManageAgentsTool())).toEqual([
      { name: "action", type: "string", required: true, enum: ["list", "steer", "continue", "stop"] },
      { name: "id", type: "string", required: false },
      { name: "message", type: "string", required: false },
      { name: "background", type: "boolean", required: false },
      { name: "reason", type: "string", required: false },
    ]);

    expect(paramShape(createSpawnAgentTool())).toEqual([
      { name: "task", type: "string", required: true },
      { name: "name", type: "string", required: true },
      { name: "role", type: "string", required: false },
      { name: "instructions", type: "string", required: false },
      { name: "tone", type: "string", required: false },
      { name: "tools", type: "array", required: false, itemsType: "string" },
      { name: "access", type: "string", required: false, enum: ["inherit", "read-only"] },
      { name: "background", type: "boolean", required: false, default: false },
    ]);

    const spawnAgents = createSpawnAgentsTool();
    expect(paramShape(spawnAgents)).toEqual([
      { name: "tasks", type: "array", required: true, itemsType: "object" },
      { name: "failFast", type: "boolean", required: false, default: false },
      { name: "maxConcurrency", type: "number", required: false },
      { name: "background", type: "boolean", required: false, default: false },
    ]);
    const tasksItems = spawnAgents.parameters.find((p) => p.name === "tasks")?.items;
    expect(tasksItems?.properties?.access).toEqual({ type: "string", enum: ["inherit", "read-only"] });
    expect(tasksItems?.properties?.background).toMatchObject({ type: "boolean" });
  });
});
