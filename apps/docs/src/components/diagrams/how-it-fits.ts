/**
 * How Reactive Agents fits together: what contains what.
 *
 * Source: the ratified ontology ("The model in one picture" and the
 * definitions under it). Every label is one of its terms; the containment is
 * the ontology's tree: a run is taken through the lifecycle by the runtime,
 * the runtime hosts the harness, the harness holds the strategy, a strategy
 * runs passes, a pass is one execution of the kernel loop, and the loop
 * repeats iterations until the exit gate ends the pass. The lifecycle phase
 * count comes from src/data/framework-facts.json.
 */
import { arrow, box, defs, frame, label, type SvgArt } from "./svg";
import { PHASES } from "./lifecycle";
import type { TextForm } from "./text";

/** The harness parts drawn beside the strategy: [name, what it covers]. */
const HARNESS_PARTS: ReadonlyArray<readonly [string, string]> = [
  ["Context", "assembly, compaction, tool surface"],
  ["Guards and gates", "guards, approval gate, exit gate"],
  ["Reactive Intelligence", "watches signals and intervenes"],
  ["Verification", "with judgment and grounding"],
];

const OBSERVABILITY = "events, traces, receipts, rax diagnose";

function wide(): SvgArt {
  const uid = "hfw";
  const out: string[] = [defs(uid, 760, 560)];
  out.push(box(20, 14, 140, 44, { title: "Builder" }), box(230, 14, 140, 44, { title: "Agent" }), box(440, 14, 140, 44, { title: "Task" }));
  out.push(arrow(uid, "M161 36H224"), label(193, 29, "builds", "dg-s", "middle"));
  out.push(arrow(uid, "M371 36H434"), label(403, 29, "runs", "dg-s", "middle"));
  out.push(arrow(uid, "M510 59V82"), label(520, 76, "as a run"));
  out.push(frame(20, 84, 720, 400, { title: "Run", sub: "one execution of a task, ending in one outcome" }));
  out.push(frame(36, 120, 688, 348, { title: "Runtime", sub: `takes the run through its ${PHASES.length} lifecycle phases` }));
  out.push(frame(52, 156, 656, 296, { title: "Harness", sub: "everything that governs the model's work in a run", kind: "accent-frame" }));
  out.push(frame(68, 196, 340, 240, { title: "Strategy", sub: "how many passes, in what shape" }));
  out.push(frame(82, 232, 312, 134, { title: "Pass", sub: "one execution of the kernel loop", kind: "loop-frame" }));
  out.push(box(94, 268, 78, 36, { title: "iteration" }), box(188, 268, 78, 36, { title: "iteration" }), box(292, 268, 90, 36, { title: "exit gate", kind: "gate" }));
  out.push(arrow(uid, "M173 286H182"), arrow(uid, "M267 286H286", { dashed: true }));
  out.push(arrow(uid, "M227 306C227 324 133 324 133 309", { loop: true }));
  out.push(label(96, 340, "Kernel: the one reasoning loop"), label(96, 357, "Iteration: one model turn"));
  out.push(box(82, 378, 312, 44, { title: "Next pass", sub: "one per plan step under plan-execute-reflect", kind: "ghost", dashed: true }));
  HARNESS_PARTS.forEach(([title, sub], i) => out.push(box(424, 196 + i * 62, 268, 52, { title, sub })));
  out.push(box(20, 496, 720, 50, { title: "Observability spans all of it", sub: OBSERVABILITY, kind: "band" }));
  return { w: 760, h: 560, body: out.join("") };
}

function narrow(): SvgArt {
  const uid = "hfn";
  const out: string[] = [defs(uid, 330, 958)];
  out.push(box(90, 8, 150, 36, { title: "Builder" }), box(90, 66, 150, 36, { title: "Agent" }), box(90, 124, 150, 36, { title: "Task" }));
  out.push(arrow(uid, "M165 45V64"), label(175, 59, "builds"));
  out.push(arrow(uid, "M165 103V122"), label(175, 117, "runs"));
  out.push(arrow(uid, "M165 161V182"), label(175, 176, "as a run"));
  out.push(frame(4, 184, 322, 706, { title: "Run", sub: "one execution of a task, one outcome", stacked: true }));
  out.push(frame(10, 236, 310, 646, { title: "Runtime", sub: `the run's ${PHASES.length} lifecycle phases`, stacked: true }));
  out.push(frame(16, 288, 298, 586, { title: "Harness", sub: "governs the model's work in a run", stacked: true, kind: "accent-frame" }));
  out.push(frame(22, 340, 286, 290, { title: "Strategy", sub: "how many passes, in what shape", stacked: true }));
  out.push(frame(28, 392, 274, 154, { title: "Pass", sub: "one execution of the kernel loop", stacked: true, kind: "loop-frame" }));
  out.push(box(34, 444, 80, 36, { title: "iteration" }), box(126, 444, 80, 36, { title: "iteration" }), box(218, 444, 80, 36, { title: "exit gate", kind: "gate" }));
  out.push(arrow(uid, "M115 462H121"), arrow(uid, "M207 462H213", { dashed: true }));
  out.push(arrow(uid, "M166 482C166 500 74 500 74 485", { loop: true }));
  out.push(label(40, 518, "Kernel: the one reasoning loop"), label(40, 535, "Iteration: one model turn"));
  out.push(box(28, 556, 274, 64, { title: "Next pass", sub: ["one per plan step under", "plan-execute-reflect"], kind: "ghost", dashed: true }));
  HARNESS_PARTS.forEach(([title, sub], i) => out.push(box(22, 640 + i * 58, 286, 50, { title, sub })));
  out.push(box(4, 900, 322, 50, { title: "Observability spans all of it", sub: OBSERVABILITY, kind: "band" }));
  return { w: 330, h: 958, body: out.join("") };
}

export const howItFits = {
  name: "how-it-fits",
  title: "How Reactive Agents fits together",
  desc:
    "Nested boxes. The builder builds an agent; the agent runs a task as a run. The run contains the runtime, " +
    "the runtime contains the harness, the harness contains the strategy, the strategy contains passes, and a pass " +
    "is the kernel loop repeating iterations until the exit gate. Observability spans all of it.",
  caption:
    "What contains what. The builder makes an agent; a run of a task is taken through its lifecycle by the runtime, " +
    "which hosts the harness. Inside the harness a strategy runs one or more passes of the kernel loop.",
  motion: false,
  wide,
  narrow,
  text: {
    intro: "From the outside in:",
    items: [
      "Builder: builds an agent.",
      "Agent: runs a task as a run.",
      {
        text: "Run: one execution of a task, ending in one outcome. It contains:",
        children: [
          {
            text: `Runtime: takes the run through its ${PHASES.length} lifecycle phases and hosts the harness.`,
            children: [
              {
                text: "Harness: everything that governs the model's work in a run. It contains:",
                children: [
                  {
                    text: "Strategy: decides how many passes run and in what shape.",
                    children: [
                      {
                        text: "Pass: one execution of the kernel loop. The `plan-execute-reflect` strategy runs one pass per plan step.",
                        children: [
                          "Kernel: the one reasoning loop. It repeats iterations.",
                          "Iteration: one model turn.",
                          "Exit gate: ends the pass.",
                        ],
                      },
                    ],
                  },
                  ...HARNESS_PARTS.map(([title, sub]) => `${title}: ${sub}.`),
                ],
              },
            ],
          },
        ],
      },
      `Observability spans all of it: ${OBSERVABILITY}.`,
    ],
  } satisfies TextForm,
};
