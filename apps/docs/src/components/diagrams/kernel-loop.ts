/**
 * The kernel loop: what one iteration does, in order, and how a pass ends.
 *
 * Source (read 2026-12-28): `KERNEL_TURN_OPERATIONS` in
 * packages/reasoning/src/kernel/loop/turn-operations.ts is the one ordered
 * list an iteration runs. Its operations map to capability folders under
 * packages/reasoning/src/kernel/capabilities/ like this:
 *   think (the kernel step)     -> reason/think.ts, then act/act.ts
 *   reactive-observer           -> reflect/reactive-observer.ts
 *   oracle-gate, early stop     -> decide/arbitrator.ts
 *   loop-detection              -> reflect/loop-detector.ts (runs after the oracle gate)
 *   learn-write                 -> learn/learning-pipeline.ts
 * An operation never ends the run itself: it proposes to the exit gate
 * (loop/exit-gate.ts); a denial continues the loop, an accept ends the pass.
 *
 * Five of the nine kernel capabilities are steps of that list. The other four
 * (sense, comprehend, attend, verify) are code those steps call, so they are
 * drawn as "inside these steps", not as stops on the loop.
 */
import { arrow, box, defs, label, type SvgArt } from "./svg";
import type { TextForm } from "./text";

interface Step {
  readonly id: string;
  /** Two short lines for the wide drawing. */
  readonly lines: readonly [string, string];
  /** One line for the narrow drawing. */
  readonly line: string;
  /** Sentence for the text form. */
  readonly text: string;
}

/** The kernel capabilities an iteration runs as steps, in code order. */
export const LOOP_STEPS: readonly Step[] = [
  { id: "reason", lines: ["assemble context,", "call the model"], line: "assemble context, call the model", text: "assemble the context and call the model (the think step)" },
  { id: "act", lines: ["guards check, then", "tools run and report"], line: "guards check, tools run and report", text: "guards check the tool calls, then the tools run and their results are recorded" },
  { id: "reflect", lines: ["score the iteration,", "detect loops"], line: "score the iteration, detect loops", text: "score the iteration and detect loops" },
  { id: "decide", lines: ["weigh proposals", "to end the pass"], line: "weigh proposals to end the pass", text: "weigh proposals to end the pass" },
  { id: "learn", lines: ["record what the", "iteration taught"], line: "record what the iteration taught", text: "record what the iteration taught" },
];

/** Kernel capabilities that work inside the steps instead of being a step. */
export const INNER_CAPABILITIES: readonly string[] = ["sense", "comprehend", "attend", "verify"];

const GATE_READS = "open work, evidence, verification";

function wide(): SvgArt {
  const uid = "klw";
  const out: string[] = [defs(uid, 760, 400)];
  const cols = [148, 356, 564];
  out.push(label(236, 22, "A pass starts", "dg-s", "middle"), arrow(uid, "M236 30V61"));
  LOOP_STEPS.slice(0, 3).forEach((s, i) => {
    out.push(box(cols[i]!, 64, 176, 76, { title: s.id, sub: s.lines, step: i }));
    if (i > 0) out.push(arrow(uid, `M${cols[i]! - 31} 102H${cols[i]! - 3}`, { loop: true }));
  });
  out.push(arrow(uid, "M652 141V213", { loop: true }));
  out.push(box(564, 216, 176, 76, { title: "decide", sub: LOOP_STEPS[3]!.lines, step: 3 }));
  out.push(arrow(uid, "M563 254H535", { loop: true }));
  out.push(box(356, 216, 176, 76, { title: "learn", sub: LOOP_STEPS[4]!.lines, step: 4 }));
  out.push(arrow(uid, "M355 254H327", { loop: true }));
  out.push(box(148, 216, 176, 76, { title: "exit gate", sub: ["reads open work,", "evidence, verification"], kind: "gate", step: 5 }));
  out.push(arrow(uid, "M147 254H104V102H145", { loop: true }));
  out.push(label(96, 174, "denied:", "dg-s", "end"), label(96, 191, "next iteration", "dg-s", "end"));
  out.push(arrow(uid, "M236 293V329"), label(246, 316, "accepted"));
  out.push(box(136, 332, 200, 52, { title: "The pass ends", sub: "with one outcome", kind: "accent" }));
  out.push(
    box(420, 326, 320, 58, {
      sub: ["Four more capabilities work inside these", `steps: ${INNER_CAPABILITIES.join(", ")}`],
      kind: "ghost",
      dashed: true,
    }),
  );
  return { w: 760, h: 400, body: out.join("") };
}

function narrow(): SvgArt {
  const uid = "kln";
  const out: string[] = [defs(uid, 330, 658)];
  out.push(label(189, 18, "A pass starts", "dg-s", "middle"), arrow(uid, "M189 24V37"));
  LOOP_STEPS.forEach((s, i) => {
    const y = 40 + i * 72;
    out.push(box(64, y, 250, 56, { title: s.id, sub: s.line, step: i }));
    out.push(arrow(uid, `M189 ${y + 57}V${y + 69}`, { loop: true }));
  });
  out.push(box(64, 400, 250, 56, { title: "exit gate", sub: GATE_READS, kind: "gate", step: 5 }));
  out.push(arrow(uid, "M63 428H28V68H61", { loop: true }));
  out.push(label(20, 476, "denied:"), label(20, 493, "next iteration"));
  out.push(arrow(uid, "M189 457V511"), label(199, 488, "accepted"));
  out.push(box(64, 514, 250, 52, { title: "The pass ends", sub: "with one outcome", kind: "accent" }));
  out.push(
    box(4, 582, 322, 62, {
      sub: ["Four more capabilities work inside these", `steps: ${INNER_CAPABILITIES.join(", ")}`],
      kind: "ghost",
      dashed: true,
    }),
  );
  return { w: 330, h: 658, body: out.join("") };
}

export const kernelLoop = {
  name: "kernel-loop",
  title: "The kernel loop: one iteration, step by step",
  desc:
    `A loop. A pass starts at ${LOOP_STEPS[0]!.id}, then runs ${LOOP_STEPS.slice(1).map((s) => s.id).join(", ")} and reaches the exit gate. ` +
    `If the exit gate denies the exit, the loop returns to ${LOOP_STEPS[0]!.id} for the next iteration. If it accepts, the pass ends with one outcome.`,
  caption:
    "One iteration of the kernel loop. A step that wants to end the pass proposes it to the exit gate; " +
    "a denial sends the loop round again. Hover or focus the diagram to step through the order.",
  motion: true,
  wide,
  narrow,
  text: {
    intro: "A pass runs the kernel loop. Each iteration runs these kernel capabilities in order:",
    ordered: true,
    items: [
      ...LOOP_STEPS.map((s) => `\`${s.id}\`: ${s.text}.`),
      {
        text: `Exit gate: reads ${GATE_READS}.`,
        children: [`Denied: the loop returns to \`${LOOP_STEPS[0]!.id}\` for the next iteration.`, "Accepted: the pass ends with one outcome."],
      },
    ],
    outro: [
      "A step that wants to end the pass proposes it to the exit gate when it runs; the gate is the only place a pass ends.",
      `Four more kernel capabilities work inside these steps: ${INNER_CAPABILITIES.map((c) => `\`${c}\``).join(", ")}.`,
    ],
  } satisfies TextForm,
};
