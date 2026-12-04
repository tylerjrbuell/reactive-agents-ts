/**
 * The durable approval lifecycle: a gated call pauses the run, and a human
 * approves or denies it from any process.
 *
 * Sources (read 2026-12-03):
 *   - a durable run that reaches an approval gate returns
 *     `status: "awaiting-approval"` (packages/runtime/src/engine/execute-stream.ts,
 *     packages/runtime/src/agent/run-contract.ts);
 *   - `approveRun(runId, opts?)`, `denyRun(runId, reason, opts?)` and
 *     `listPendingApprovals()` (packages/runtime/src/agent/durable-facade.ts);
 *   - what each does: guides/durable-hitl.md ("approveRun resumes from the
 *     exact checkpoint and executes the same call the human reviewed";
 *     "denyRun injects the denial as an observation").
 */
import { arrow, box, defs, label, type SvgArt } from "./svg";
import type { TextForm } from "./text";

function wide(): SvgArt {
  const uid = "daw";
  const out: string[] = [defs(uid, 760, 290)];
  out.push(box(8, 30, 170, 64, { title: "run() / runStream()", sub: "a durable run" }));
  out.push(arrow(uid, "M179 62H211"));
  out.push(box(214, 30, 170, 64, { title: "Gated tool call", sub: "needs approval" }));
  out.push(arrow(uid, "M385 62H417"));
  out.push(box(420, 30, 200, 64, { title: "awaiting-approval", mono: true, sub: ["checkpoint saved;", "the process may exit"], kind: "accent" }));
  out.push(arrow(uid, "M520 95V135H390V187"), arrow(uid, "M520 135H632V187"));
  out.push(label(510, 127, "from any process", "dg-s", "end"));
  out.push(box(290, 190, 200, 76, { title: "approveRun(runId)", mono: true, sub: ["resumes from the checkpoint;", "runs the same call"] }));
  out.push(box(520, 190, 224, 76, { title: "denyRun(runId, reason)", mono: true, sub: ["the call does not run; the", "agent reacts to the denial"] }));
  return { w: 760, h: 290, body: out.join("") };
}

function narrow(): SvgArt {
  const uid = "dan";
  const out: string[] = [defs(uid, 330, 440)];
  out.push(box(40, 8, 250, 52, { title: "run() / runStream()", sub: "a durable run" }));
  out.push(arrow(uid, "M165 61V79"));
  out.push(box(40, 80, 250, 52, { title: "Gated tool call", sub: "needs approval" }));
  out.push(arrow(uid, "M165 133V151"));
  out.push(box(40, 152, 250, 64, { title: "awaiting-approval", mono: true, sub: ["checkpoint saved;", "the process may exit"], kind: "accent" }));
  out.push(arrow(uid, "M165 217V253"));
  out.push(label(176, 240, "from any process"));
  out.push(box(40, 256, 250, 72, { title: "approveRun(runId)", mono: true, sub: ["resumes from the checkpoint;", "runs the same call"] }));
  out.push(arrow(uid, "M165 235H22V388H37"));
  out.push(box(40, 352, 250, 72, { title: "denyRun(runId, reason)", mono: true, sub: ["the call does not run; the", "agent reacts to the denial"] }));
  return { w: 330, h: 440, body: out.join("") };
}

export const durableApproval = {
  name: "durable-approval",
  title: "The durable approval lifecycle",
  desc:
    "A durable run reaches a gated tool call and pauses with the status awaiting-approval, after saving a checkpoint; the process may exit. " +
    "From any process, approveRun resumes from the checkpoint and runs the same call, and denyRun skips the call and lets the agent react to the denial.",
  caption: "The pause is stored, not held in memory: any process can answer it later.",
  motion: false,
  wide,
  narrow,
  text: {
    intro: "A durable run with an approval gate goes through these steps:",
    ordered: true,
    items: [
      "`run()` or `runStream()` reaches a gated tool call.",
      "The run pauses with `status: \"awaiting-approval\"`. A checkpoint is saved, so the process may exit.",
      {
        text: "From any process, a human decides:",
        children: [
          "`approveRun(runId)` resumes from the checkpoint and runs the same call the human reviewed.",
          "`denyRun(runId, reason)` does not run the call; the denial becomes an observation and the agent reacts to it.",
        ],
      },
    ],
  } satisfies TextForm,
};
