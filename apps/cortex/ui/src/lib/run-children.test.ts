import { describe, expect, it } from "bun:test";
import { get } from "svelte/store";
import { createAgentStore } from "./stores/agent-store.js";
import { runChildrenOf } from "./run-children.js";

const ROOT = "task-root";
const C1_RUN = `${ROOT}.alpha-0a1b2c3d`;

type Store = ReturnType<typeof createAgentStore>;

const send = (store: Store, taskId: string, type: string, payload: Record<string, unknown>): void =>
  store.handleLiveMessage({ agentId: `agent-${taskId}`, runId: taskId, type, payload: { taskId, ...payload } });

function seed(): Store {
  const store = createAgentStore({ loadOnInit: false, now: () => 1_700_000_000_000 });
  send(store, ROOT, "AgentStarted", { rootRunId: ROOT, depth: 0, agentDisplayName: "lead", task: "Research X" });
  send(store, "task-c1", "AgentStarted", { rootRunId: ROOT, parentRunId: ROOT, depth: 1, agentDisplayName: "alpha", task: "Find   sources\nfor X" });
  send(store, "task-g1", "AgentStarted", { rootRunId: ROOT, parentRunId: C1_RUN, depth: 2, agentDisplayName: "gamma", task: "Read one" });
  send(store, "task-c1", "AgentCompleted", { success: true });
  return store;
}

describe("runChildrenOf", () => {
  it("lists a run's descendants in tree order with relative depth, status and a clipped task", () => {
    const store = seed();
    const rows = runChildrenOf(get(store.hierarchy), ROOT);
    expect(rows.map((r) => [r.name, r.depth])).toEqual([["alpha", 1], ["gamma", 2]]);
    expect(rows[0]).toMatchObject({ runId: "task-c1", task: "Find sources for X", href: "/run/task-c1" });
    expect(rows[0]!.status.tone).toBe("done");
    expect(rows[1]!.status.tone).toBe("running");
  });

  it("depth is relative to the viewed run, so a child's own view starts at 1", () => {
    const rows = runChildrenOf(get(seed().hierarchy), "task-c1");
    expect(rows.map((r) => [r.runId, r.depth])).toEqual([["task-g1", 1]]);
  });

  it("is empty for a leaf and for a run the desk does not know", () => {
    const h = get(seed().hierarchy);
    expect(runChildrenOf(h, "task-g1")).toEqual([]);
    expect(runChildrenOf(h, "nope")).toEqual([]);
  });
});
