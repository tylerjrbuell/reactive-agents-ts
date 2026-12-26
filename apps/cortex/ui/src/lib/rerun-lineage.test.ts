import { describe, expect, it } from "bun:test";
import {
  canForkFrom,
  changeRows,
  changesOfDraft,
  changesWords,
  childrenHeading,
  draftOfLaunch,
  fetchRunLineage,
  forkAtOf,
  iterationCapHint,
  iterationOfCheckpoint,
  lineageWords,
  maxIterationsProblem,
  startFork,
  startRerun,
  type RunChild,
} from "./rerun-lineage.js";

const launch = { prompt: "find the answer", provider: "ollama", model: "qwen3:8b", strategy: "reactive", maxIterations: 8 };

describe("draftOfLaunch / changesOfDraft", () => {
  it("starts from the run's own values and sends only what differs", () => {
    const original = draftOfLaunch(launch);
    expect(original).toEqual({ provider: "ollama", model: "qwen3:8b", strategy: "reactive", maxIterations: "8", task: "find the answer" });
    expect(changesOfDraft(original, original)).toEqual({});
    expect(changesOfDraft(original, { ...original, model: "llama3", maxIterations: "3" })).toEqual({ model: "llama3", maxIterations: 3 });
  });
  it("treats a blank field as keep and a cleared cap as no change", () => {
    const original = draftOfLaunch(launch);
    expect(changesOfDraft(original, { ...original, model: "  ", maxIterations: "" })).toEqual({});
  });
  it("copes with a run that stored no values", () => {
    expect(draftOfLaunch(null)).toEqual({ provider: "", model: "", strategy: "", maxIterations: "", task: "" });
    expect(changesOfDraft(draftOfLaunch(null), { provider: "test", model: "", strategy: "", maxIterations: "", task: "" })).toEqual({ provider: "test" });
  });
});

describe("maxIterationsProblem", () => {
  it("allows blank and 1..200 whole numbers only", () => {
    expect(maxIterationsProblem("")).toBeUndefined();
    expect(maxIterationsProblem("12")).toBeUndefined();
    for (const bad of ["0", "-1", "2.5", "abc", "201"]) expect(maxIterationsProblem(bad)).toBeDefined();
  });
});

describe("iterationCapHint (a fork's cap counts past the fork point)", () => {
  it("tells a rerun the cap is the run's total and a fork that it is how many more iterations it may run", () => {
    expect(iterationCapHint(false)).toBe("Blank keeps the original cap.");
    expect(iterationCapHint(true)).toBe("Blank keeps the original cap. A fork may run this many more iterations after the fork point.");
  });
  it("labels the fork's change row for what it is", () => {
    const original = draftOfLaunch(launch);
    expect(changeRows(original, { maxIterations: 3 }, false, true)).toEqual([{ label: "Iterations after the fork point", from: "8", to: "3" }]);
    expect(changeRows(original, { maxIterations: 3 }, false, false)).toEqual([{ label: "Iteration cap", from: "8", to: "3" }]);
  });
});

describe("changeRows", () => {
  const original = draftOfLaunch(launch);
  it("lists each change against the original", () => {
    expect(changeRows(original, { model: "llama3", maxIterations: 3 })).toEqual([
      { label: "Model", from: "qwen3:8b", to: "llama3" },
      { label: "Iteration cap", from: "8", to: "3" },
    ]);
  });
  it("says the model resets when only the provider changes, and notes an edited instruction", () => {
    const rows = changeRows(original, { provider: "test" }, true);
    expect(rows.map((r) => r.label)).toEqual(["Provider", "Model", "Instruction"]);
    expect(rows[1]?.to).toContain("default");
  });
  it("is empty when nothing differs", () => {
    expect(changeRows(original, {})).toEqual([]);
  });
});

describe("iteration numbering", () => {
  it("maps the run view's iteration N to checkpoint N-1 and back", () => {
    expect(forkAtOf(1)).toBe(0);
    expect(forkAtOf(3)).toBe(2);
    expect(forkAtOf(0)).toBe(0);
    expect(iterationOfCheckpoint(forkAtOf(4))).toBe(4);
  });
  it("offers a fork only up to the last checkpoint", () => {
    const fork = { available: true, latestIteration: 2 } as const;
    expect(canForkFrom(fork, 3)).toBe(true);
    expect(canForkFrom(fork, 4)).toBe(false);
    expect(canForkFrom({ available: false, reason: "x" }, 1)).toBe(false);
    expect(canForkFrom(undefined, 1)).toBe(false);
  });
  it("allows forking a waiting run paused on iteration 1 (checkpoint 0, zero completed iterations)", () => {
    const fork = { available: true, latestIteration: 0 } as const;
    const emptyForkIter = iterationOfCheckpoint(fork.latestIteration);
    expect(emptyForkIter).toBe(1);
    expect(canForkFrom(fork, emptyForkIter)).toBe(true);
  });
});

describe("words", () => {
  it("names the origin and, for a fork, the iteration in the run view's numbering", () => {
    expect(lineageWords({ kind: "rerun", of: "abcdef123456", changes: {} })).toMatch(/^Rerun of /);
    expect(lineageWords({ kind: "fork", of: "abcdef123456", atIteration: 2, changes: {} })).toMatch(/^Forked from .* at iteration 3$/);
    expect(lineageWords({ kind: "fork", of: "abcdef123456", changes: {} })).toMatch(/^Forked from /);
  });
  it("words the recorded changes", () => {
    expect(changesWords({ model: "m", maxIterations: 2, instructionEdited: true })).toBe("model m, iteration cap 2, instruction edited");
    expect(changesWords({})).toBe("");
    expect(changesWords({ maxIterations: 2 }, true)).toBe("2 iterations after the fork point");
  });
  it("heads the children by kind and count", () => {
    const c = (kind: "rerun" | "fork"): RunChild => ({ runId: kind, startedAt: 1, status: "completed", lineage: { kind, of: "o", changes: {} } });
    expect(childrenHeading([c("rerun"), c("rerun")])).toBe("Reruns (2)");
    expect(childrenHeading([c("fork")])).toBe("Forks (1)");
    expect(childrenHeading([c("fork"), c("rerun")])).toBe("Reruns and forks (2)");
  });
});

describe("requests", () => {
  const reply = (status: number, body: unknown): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;

  it("posts the changes to the rerun route and returns the new run id", async () => {
    let seen: { url: string; body: unknown } | undefined;
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen = { url, body: JSON.parse(String(init.body)) };
      return new Response(JSON.stringify({ runId: "new-1" }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await startRerun("run/1", { model: "m" }, fetchFn)).toEqual({ ok: true, runId: "new-1" });
    expect(seen?.url).toContain("/api/runs/run%2F1/rerun");
    expect(seen?.body).toEqual({ model: "m" });
  });
  it("posts a fork with the checkpoint, the changes and the edited task", async () => {
    let body: unknown;
    const fetchFn = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ runId: "f-1" }), { status: 200 });
    }) as unknown as typeof fetch;
    await startFork("r", 2, { model: "m" }, "do it again", fetchFn);
    expect(body).toEqual({ at: 2, model: "m", task: "do it again" });
  });
  it("returns the server's reason in words, or a network error", async () => {
    expect(await startRerun("r", {}, reply(400, { error: "Workspace directory does not exist" }))).toEqual({ ok: false, error: "Workspace directory does not exist" });
    expect(await startRerun("r", {}, reply(500, {}))).toEqual({ ok: false, error: "The server answered 500." });
    const down = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await startFork("r", 0, {}, undefined, down)).toEqual({ ok: false, error: "offline" });
  });
  it("reads the lineage, or null when it cannot", async () => {
    const info = { children: [], fork: { available: false, reason: "no checkpoint" } } as const;
    expect(await fetchRunLineage("r", reply(200, info))).toEqual(info);
    expect(await fetchRunLineage("r", reply(404, {}))).toBeNull();
  });
});
