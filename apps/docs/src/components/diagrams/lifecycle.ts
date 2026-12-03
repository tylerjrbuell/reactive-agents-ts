/**
 * The run lifecycle: the lifecycle phases in order, the three the kernel fires
 * once per iteration, and the three hook points on every phase.
 *
 * Sources: the phase names and their count come from
 * src/data/framework-facts.json (`phases`, generated from the
 * `LifecyclePhase` literal in packages/runtime/src/types.ts). Which phases
 * loop is `KernelTurnPhase` in packages/runtime/src/lifecycle-hook-types.ts.
 * The hook timings are `HookTiming` in packages/runtime/src/types.ts. The
 * optional phases are the ones whose `skip` reads a config flag in
 * packages/runtime/src/engine/phases/*.ts. tests/diagrams.test.ts fails when a
 * phase is added, renamed or removed without this file following.
 */
import facts from "../../data/framework-facts.json";
import { arrow, box, defs, frame, label, type SvgArt } from "./svg";
import type { TextForm } from "./text";

/** Lifecycle phase ids in run order (generated). */
export const PHASES: readonly string[] = facts.phases;

/** The lifecycle phases the kernel fires once per iteration. */
export const ITERATION_PHASES: readonly string[] = ["think", "act", "observe"];

/** Phases the runtime skips unless their feature is enabled, with the feature's name. */
export const OPTIONAL_PHASES: Readonly<Record<string, string>> = {
  guardrail: "guardrails",
  "cost-route": "model routing",
  verify: "verification",
  "cost-track": "cost tracking",
  audit: "audit",
};

/** What each phase does, for the text form. Keys must equal `PHASES`. */
export const PHASE_PURPOSE: Readonly<Record<string, string>> = {
  bootstrap: "initialize the execution context and load memories",
  guardrail: "check the input for injection, PII and policy violations",
  "cost-route": "estimate task complexity and route to a model",
  "strategy-select": "choose the reasoning strategy",
  think: "the model call of one iteration",
  act: "run the tool calls the model asked for",
  observe: "take in the tool results",
  verify: "check the answer's quality and confidence",
  "memory-flush": "persist new memories",
  "cost-track": "record token usage and cost",
  audit: "log the run for compliance and monitoring",
  complete: "finalize the run and return the result",
};

/** Hook timings every phase supports. */
export const HOOK_TIMINGS = ["before", "after", "on-error"] as const;

const before = PHASES.slice(0, PHASES.indexOf(ITERATION_PHASES[0]!));
const after = PHASES.slice(PHASES.indexOf(ITERATION_PHASES[ITERATION_PHASES.length - 1]!) + 1);

/** A phase node with its three hook marks: before (left), after (right), on-error (bottom). */
function phase(id: string, x: number, y: number, w: number, h: number): string {
  const marks =
    `<circle class="dg-hook-before" cx="${x}" cy="${y + h / 2}" r="4"/>` +
    `<circle class="dg-hook-after" cx="${x + w}" cy="${y + h / 2}" r="4"/>` +
    `<path class="dg-hook-error" d="M${x + w - 22} ${y + h - 5}l5 5-5 5-5-5z"/>`;
  return box(x, y, w, h, { title: id, mono: true, step: PHASES.indexOf(id), dashed: id in OPTIONAL_PHASES }) + marks;
}

function legend(x: number, y: number, split: boolean): string {
  const row2 = split ? y + 24 : y;
  const x2 = split ? x : x + 392;
  // The narrow drawing has no room for the full lead-in.
  const lead = split ? "Hooks:" : "Hooks on every phase:";
  const o = x + (split ? 58 : 156);
  return (
    label(x, y, lead) +
    `<circle class="dg-hook-before" cx="${o}" cy="${y - 4}" r="4"/>` +
    label(o + 9, y, "before") +
    `<circle class="dg-hook-after" cx="${o + 66}" cy="${y - 4}" r="4"/>` +
    label(o + 75, y, "after") +
    `<path class="dg-hook-error" d="M${o + 124} ${y - 9}l5 5-5 5-5-5z"/>` +
    label(o + 134, y, "on-error") +
    `<g class="dg-node dg-box dg-dashed"><rect x="${x2}" y="${row2 - 13}" width="26" height="16" rx="4"/></g>` +
    label(x2 + 34, row2, "runs only when its feature is enabled")
  );
}

function wide(): SvgArt {
  const W = 760;
  const uid = "lcw";
  const out: string[] = [defs(uid, W, 380)];
  const row = (ids: readonly string[], y: number) => {
    const gap = 20;
    const w = (700 - gap * (ids.length - 1)) / ids.length;
    ids.forEach((id, i) => {
      const x = 30 + i * (w + gap);
      out.push(phase(id, x, y, w, 44));
      if (i > 0) out.push(arrow(uid, `M${x - gap + 5} ${y + 22}H${x - 6}`));
    });
    return w;
  };
  out.push(label(30, 18, "The runtime fires these once per run"));
  const w1 = row(before, 28);
  // Into the loop: from the last pre-loop phase, around the frame, into think.
  const lastX = 30 + (before.length - 1) * (w1 + 20) + w1 / 2;
  out.push(arrow(uid, `M${lastX} 74V90H120V172H169`));
  out.push(frame(150, 104, 460, 118, { title: "Kernel loop", sub: "the kernel fires these once per iteration", kind: "loop-frame" }));
  ITERATION_PHASES.forEach((id, i) => {
    const x = 176 + i * 144;
    out.push(phase(id, x, 150, 120, 44));
    if (i > 0) out.push(arrow(uid, `M${x - 19} 172H${x - 6}`));
  });
  out.push(arrow(uid, "M524 196C524 216 236 216 236 199", { loop: true }));
  // Out of the loop, down to the post-loop row.
  const w3 = (700 - 20 * (after.length - 1)) / after.length;
  out.push(arrow(uid, `M589 172H650V248H${30 + w3 / 2}V265`));
  out.push(label(380, 242, "after the exit gate ends the last pass", "dg-s", "middle"));
  row(after, 266);
  out.push(legend(30, 346, false));
  return { w: W, h: 366, body: out.join("") };
}

function narrow(): SvgArt {
  const W = 330;
  const uid = "lcn";
  const X = 20;
  const BW = 236;
  const H = 38;
  const out: string[] = [defs(uid, W, 800)];
  const column = (ids: readonly string[], y0: number) => {
    ids.forEach((id, i) => {
      const y = y0 + i * 50;
      out.push(phase(id, X, y, BW, H));
      if (i > 0) out.push(arrow(uid, `M${X + BW / 2} ${y - 12}V${y - 2}`));
    });
  };
  out.push(label(X, 18, "The runtime fires these once per run"));
  column(before, 28);
  const loopTop = 28 + before.length * 50 + 2;
  out.push(arrow(uid, `M${X + BW / 2} ${loopTop - 14}V${loopTop + 36}`));
  out.push(frame(8, loopTop, 314, 222, { title: "Kernel loop", kind: "loop-frame" }));
  column(ITERATION_PHASES, loopTop + 38);
  const thinkY = loopTop + 38 + H / 2;
  const observeY = loopTop + 38 + 100 + H / 2;
  out.push(arrow(uid, `M${X + BW + 7} ${observeY}C306 ${observeY} 306 ${thinkY} ${X + BW + 9} ${thinkY}`, { loop: true }));
  const afterLoop = loopTop + 38 + 100 + H;
  out.push(label(150, afterLoop + 26, "fire once per iteration"));
  out.push(arrow(uid, `M${X + BW / 2} ${afterLoop}V${afterLoop + 92}`));
  out.push(label(150, afterLoop + 64, "after the exit gate"));
  out.push(label(150, afterLoop + 81, "ends the last pass"));
  const tail = afterLoop + 94;
  column(after, tail);
  const end = tail + (after.length - 1) * 50 + H;
  out.push(legend(X, end + 28, true));
  return { w: W, h: end + 66, body: out.join("") };
}

const optionalNote = (id: string): string => (id in OPTIONAL_PHASES ? ` Runs only when ${OPTIONAL_PHASES[id]} is enabled.` : "");

export const lifecycle = {
  name: "lifecycle",
  title: `The run lifecycle: ${PHASES.length} lifecycle phases`,
  desc:
    `A run moves through ${PHASES.length} lifecycle phases in order. ${before.join(", ")} run once, then ` +
    `${ITERATION_PHASES.join(", ")} repeat once per iteration inside the kernel loop, then ${after.join(", ")} run once. ` +
    `Every phase takes hooks before, after and on error.`,
  caption:
    `The run lifecycle. The runtime takes every run through ${PHASES.length} lifecycle phases; ` +
    `${ITERATION_PHASES.join(", ")} repeat once per iteration. Hover or focus the diagram to step through the order.`,
  motion: true,
  wide,
  narrow,
  text: {
    intro: `A run moves through ${PHASES.length} lifecycle phases, in this order:`,
    ordered: true,
    items: PHASES.map((id) => {
      const loop = ITERATION_PHASES.includes(id) ? " Fired by the kernel once per iteration." : "";
      return `\`${id}\`: ${PHASE_PURPOSE[id] ?? ""}.${loop}${optionalNote(id)}`;
    }),
    outro: [
      `The runtime fires ${[...before, ...after].map((id) => `\`${id}\``).join(", ")} once per run. ` +
        `The kernel fires ${ITERATION_PHASES.map((id) => `\`${id}\``).join(", ")} once per iteration, ` +
        "until the exit gate ends the last pass.",
      `Every phase takes hooks at three points: ${HOOK_TIMINGS.map((t) => `\`${t}\``).join(", ")}.`,
    ],
  } satisfies TextForm,
};
