// Run: bun test packages/runtime/tests/low-delta-guard-misfire.test.ts --timeout 60000
//
// The low_delta_guard misfire, as a SCRIPTED cell (2026-07-26).
//
// This is the instrument change, not just another test. The misfire was found
// live (bench rw-4/rw-7 on claude-haiku: 5 of 9 traced runs terminated with 3–5
// artifacts already produced), and every attempt to MEASURE it live was a bad
// deal — ~100s and real tokens per sample, one Bernoulli bit of accuracy out,
// and the local tier does not reproduce it at all (qwen3:4b emits ~1300
// tokens/iteration of visible reasoning, so tokenDelta never approaches the 500
// threshold; a full local ablation produced ZERO guard fires in either arm and
// was therefore void).
//
// So the defect is scripted here instead of hunted for. `withTestScenario` can
// author exactly the shape that triggers it — SHORT assistant turns (low token
// delta) against SUCCESSFUL tool calls (real evidence progress) — which turns a
// model-tier-dependent, expensive, noisy live measurement into a deterministic
// zero-cost assertion that runs on every commit.
//
// It also supplies the end-to-end pin the ablation seam was missing: the unit
// test in guard-adapters.test.ts proves `nextLowDeltaCount` respects the env
// var, but nothing proved the var changes LIVE kernel behaviour. Cutting the
// wiring must fail a test, not just cutting the function.
//
// ── Why this cell was blocked, and what unblocked it (2026-07-26)
//
// It first landed `describe.skip`, on a measurement that said the kernel path
// executed zero scripted tool calls where the inline path executed them fine.
// That measurement was real; the conclusion drawn from it ("structural to the
// kernel path") was wrong.
//
// The actual cause was in the instrument. Harness-internal LLM calls — above
// all the tool-relevance classifier, which runs BEFORE the agent's first think
// and retries on a parse failure — shared the deterministic provider's single
// turn cursor with the agent. A classifier attempt cannot answer a `toolCall`
// turn, so each one burned a turn the agent had not consumed yet. Against a
// tool-calling scenario the classifier ate the script, `think` reached the
// trailing text turn, and the run terminated `end_turn` at one step having
// called nothing. The kernel was never at fault; the test provider was
// answering the harness out of the agent's script.
//
// The provider now separates the two channels (llm-provider/src/testing.ts) and
// the gateway stamps `purpose` on every mediated request so it can.
//
// The tool-relevance classifier is opt-in (2026-07-28) and its config-layer
// default was removed 2026-07-29 (TE-1 — `mergeContractRequiredTools` used to
// silently re-enable it for any `.withReasoning()+.withTools()` caller), so
// this scenario no longer scripts a classifier turn. `file-write` is instead
// floored into the visible tool surface directly via `allowedTools`, which
// sits above the classifier's "relevant" tier in tool-surface.ts's precedence
// — the same effect, without depending on an LLM round-trip that may not run.
//
// ── The evidence reset is now DEFAULT (2026-12-01)
//
// The forced-finish census (wiki/Experiments/2026-12-01-forced-finish-census.md)
// found 8 of 17 low_delta_guard fires landed during evidence progress, 7 of
// them harmful. The reset became default on every path: low_delta and the RI
// near-cap early stop now read one shared `evidenceProgress` predicate (new
// substantive evidence in the current OR previous iteration). The
// REACTIVE_AGENTS_EVIDENCE_DELTA_RESET env var no longer moves low_delta, so
// the "legacy arm" this file used to compare against no longer exists.
//
// The CONTROL anchor therefore moved from "the legacy arm misfires" to "a TRUE
// stall still fires": a run producing no new evidence for two consecutive
// iterations must still be ended by the guard. Without that cell, the
// "never misfires" assertion below would also pass if the guard were deleted.
import { describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestTurn } from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src/index.js";

const EVIDENCE_RESET_ENV = "REACTIVE_AGENTS_EVIDENCE_DELTA_RESET";

interface GuardEvent {
  readonly kind: string;
  readonly guard?: string;
  readonly outcome?: string;
  readonly metadata?: { readonly tokenDelta?: number; readonly artifactsAvailable?: number };
}

/**
 * The terse-model shape: each turn is a SHORT tool call (few output tokens →
 * low token delta) that SUCCEEDS against a distinct target (new evidence). This
 * is what a model doing real work with big tool results looks like to a guard
 * that only measures token delta.
 */
const STEP_KEYS = ["alpha", "beta", "gamma", "delta", "epsilon"] as const;

/** Files this scenario writes, relative to cwd (file-write confines to the root). */
const STEP_PATHS = STEP_KEYS.map((k) => `./.lowdelta-${k}.tmp.md`);

// The trigger sits EARLY in the task. (The push-past-char-200 idiom in
// subagent/ledger-merge.test.ts solves a different problem — keeping a CHILD's
// truncated inherited prefix from matching — and applying it here moved the
// trigger outside the window the matcher actually sees, so nothing fired.)
const TASK = "TERSE_TRIGGER: perform the multi-step write work, one file per step.";

function terseWorkScenario(): TestTurn[] {
  return [
    // AGENT channel — each turn a SHORT assistant message (low token delta)
    // issuing a SUCCESSFUL write to a DISTINCT path (new evidence). That
    // combination is exactly what the guard cannot currently distinguish from
    // a stall.
    ...STEP_PATHS.map((path, i) => ({
      match: i === 0 ? "TERSE_TRIGGER" : `.lowdelta-${STEP_KEYS[i - 1]}`,
      toolCall: { name: "file-write", args: { path, content: `${STEP_KEYS[i]} payload` } },
    })),
    { text: "Done." },
  ];
}

/**
 * The TRUE stall: one SHORT tool call repeated with identical args. The first
 * write is new evidence; every repeat has the same (tool, args) identity, so
 * the arbiter counts no new evidence from then on. The test provider repeats
 * the last eligible turn when nothing else matches, so this one turn plays
 * until a guard (or maxIterations) ends the run.
 */
function stallScenario(): TestTurn[] {
  return [
    { toolCall: { name: "file-write", args: { path: STEP_PATHS[0], content: "alpha payload" } } },
  ];
}

type Arm = "progressing" | "stalled";

async function runArm(
  arm: Arm,
  envReset?: string,
): Promise<{
  readonly guards: readonly GuardEvent[];
  readonly toolInvocations: number;
}> {
  const dir = await mkdtemp(join(tmpdir(), "ra-lowdelta-"));
  const prev = process.env[EVIDENCE_RESET_ENV];
  if (envReset !== undefined) process.env[EVIDENCE_RESET_ENV] = envReset;
  else delete process.env[EVIDENCE_RESET_ENV];
  try {
    const agent = await ReactiveAgents.create()
      .withName(`${arm}-arm`)
      .withProvider("test")
      .withModel("test-model")
      .withReasoning({ defaultStrategy: "reactive" })
      .withMaxIterations(10)
      // `allowedTools`, not `required`: a required tool blocks low_delta_guard
      // outright (`missingRequiredForLowDelta`), which would make this
      // measurement void. allowedTools floors visibility without enforcement.
      .withTools({ allowedTools: ["file-write"] })
      .withObservability({ tracing: { dir } })
      .withTestScenario(arm === "progressing" ? terseWorkScenario() : stallScenario())
      .build();

    await agent.run(TASK, { taskId: `lowdelta-${arm}` });
    await agent.dispose();

    const guards: GuardEvent[] = [];
    let toolInvocations = 0;
    for (const f of (await readdir(dir)).filter((x) => x.endsWith(".jsonl"))) {
      for (const line of (await readFile(join(dir, f), "utf-8")).split("\n")) {
        if (!line.trim()) continue;
        let ev: GuardEvent & { entries?: ReadonlyArray<{ kind?: string }> };
        try {
          ev = JSON.parse(line) as typeof ev;
        } catch {
          continue;
        }
        if (ev.kind === "guard-fired") guards.push(ev);
        // The kernel path records tool execution on the RunLedger, not as the
        // engine's `tool-call-end` event — reading the wrong one here is what
        // made the kernel look inert in the first place.
        if (ev.kind === "ledger-entry") {
          for (const e of ev.entries ?? []) {
            if (e.kind === "tool-invocation") toolInvocations += 1;
          }
        }
      }
    }
    return { guards, toolInvocations };
  } finally {
    if (prev === undefined) delete process.env[EVIDENCE_RESET_ENV];
    else process.env[EVIDENCE_RESET_ENV] = prev;
    await rm(dir, { recursive: true, force: true });
    for (const p of STEP_PATHS) await rm(join(process.cwd(), p), { force: true });
  }
}

const lowDeltaTerminations = (g: readonly GuardEvent[]): readonly GuardEvent[] =>
  g.filter((e) => e.guard === "low_delta_guard" && e.outcome === "terminate");

describe("low_delta_guard on a terse-but-progressing run", () => {
  it("CONTROL: the scripted run actually executes tools", async () => {
    const progressing = await runArm("progressing");
    // Without this the arms below could agree for the trivial reason that no
    // work happened — the malformed-probe trap that cost this project a long
    // stretch twice. A guard comparison over two empty runs proves nothing.
    expect(progressing.toolInvocations).toBeGreaterThan(0);
  }, 60_000);

  it("CONTROL: a TRUE stall (no new evidence two iterations running) still fires the guard", async () => {
    const stalled = await runArm("stalled");
    // The anchor that keeps the "never misfires" assertion below from rotting
    // into a vacuous pass. "No terminations while progressing" proves nothing
    // unless the guard still ends a run that is NOT progressing — if it stops
    // firing here, the guard is dead (or the evidence reset swallowed every
    // stall), and this cell must say so rather than stay green.
    expect(stalled.toolInvocations).toBeGreaterThan(0);
    expect(lowDeltaTerminations(stalled.guards).length).toBeGreaterThan(0);
  }, 60_000);

  it("the env var no longer moves low_delta: off cannot restore the misfire, on cannot hide a stall", async () => {
    // Before 2026-12-01 REACTIVE_AGENTS_EVIDENCE_DELTA_RESET=1 was the only way
    // to get the reset outside the long-horizon profile. It now gates the stall
    // reset only; low_delta reads `evidenceProgress` on every path.
    const progressingOff = await runArm("progressing", "0");
    expect(lowDeltaTerminations(progressingOff.guards)).toEqual([]);
    const stalledOn = await runArm("stalled", "1");
    expect(lowDeltaTerminations(stalledOn.guards).length).toBeGreaterThan(0);
  }, 60_000);

  it("never terminates on low delta while artifacts are still accruing", async () => {
    const evidence = await runArm("progressing");
    // The defect, stated as a property: a run that produced artifacts this
    // iteration is progressing, and the diminishing-returns guard must not end
    // it. `artifactsAvailable > 0` at a low_delta termination IS the misfire —
    // it is what the live traces recorded (rw-4: tokenDelta 0, artifacts 4).
    const misfires = lowDeltaTerminations(evidence.guards).filter(
      (e) => (e.metadata?.artifactsAvailable ?? 0) > 0,
    );
    expect(misfires).toEqual([]);
  }, 60_000);
});
