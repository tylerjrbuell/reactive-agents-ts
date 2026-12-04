/**
 * The Reactive Intelligence control flow: how one kernel iteration is scored
 * and how the score can end a pass early.
 *
 * Sources (read 2026-12-03):
 *   - the reactive observer scores each iteration's thought, appends it to
 *     `entropyHistory` and evaluates the controller
 *     (packages/reasoning/src/kernel/capabilities/reflect/reactive-observer.ts);
 *   - five entropy sources: packages/reactive-intelligence/src/sensor/
 *     (token, structural, semantic, behavioral, context-pressure);
 *   - three controller decisions today: `early-stop`, `switch-strategy`,
 *     `tool-failure-redirect` (packages/reactive-intelligence/src/types.ts
 *     `ControllerDecision`; the controller flags are `earlyStop`,
 *     `strategySwitch`, `toolFailureRedirect`);
 *   - thresholds come from `EntropySensorService.getCalibration(modelId)`,
 *     backed by the `CalibrationStore`; after a run the store is updated by
 *     the learning engine (learning/learning-engine.ts: `computeCalibration`
 *     then `calibrationStore.save`) and by the TaskCompleted subscriber, which
 *     also emits `CalibrationDrift` on drift
 *     (sensor/calibration-update-subscriber.ts);
 *   - an `early-stop` decision reaches the exit gate
 *     (reasoning/src/kernel/capabilities/decide/arbitration-types.ts
 *     `controller-early-stop`).
 * The text diagram this replaces said "10 evaluators"; the controller has
 * three decisions (the other evaluators were removed, see the page).
 */
import { arrow, box, defs, label, type SvgArt } from "./svg";
import type { TextForm } from "./text";

export const ENTROPY_SOURCES: readonly string[] = ["token", "structural", "semantic", "behavioral", "context pressure"];
export const CONTROLLER_DECISIONS: readonly string[] = ["early-stop", "switch-strategy", "tool-failure-redirect"];

function wide(): SvgArt {
  const uid = "rcw";
  const out: string[] = [defs(uid, 760, 300)];
  out.push(box(8, 40, 168, 76, { title: "Kernel iteration", sub: ["the reactive observer", "runs after each one"] }));
  out.push(arrow(uid, "M177 78H197"));
  out.push(box(200, 40, 168, 76, { title: "Entropy sensor", sub: ["scores the thought,", "5 sources"] }));
  out.push(arrow(uid, "M369 78H389"));
  out.push(box(392, 40, 168, 76, { title: "Controller", sub: ["3 decisions: early stop,", "switch, tool redirect"] }));
  out.push(arrow(uid, "M561 78H581"));
  out.push(box(584, 40, 168, 76, { title: "Decisions", sub: ["ReactiveDecision event,", "kept for the exit gate"] }));
  out.push(label(8, 22, "After every iteration"));
  out.push(box(200, 170, 168, 70, { title: "Calibration store", sub: ["SQLite, per model", "thresholds"], kind: "ghost" }));
  out.push(arrow(uid, "M284 169V119"));
  out.push(arrow(uid, "M668 117V167"));
  out.push(box(584, 170, 168, 70, { title: "Exit gate", sub: ["an early-stop decision", "ends the loop"], kind: "gate" }));
  out.push(label(8, 272, "After each run, the store is updated from its entropy scores; a drift emits CalibrationDrift."));
  return { w: 760, h: 300, body: out.join("") };
}

function narrow(): SvgArt {
  const uid = "rcn";
  const out: string[] = [defs(uid, 330, 540)];
  out.push(box(64, 8, 250, 56, { title: "Kernel iteration", sub: "reactive observer runs after each" }));
  out.push(arrow(uid, "M189 65V83"));
  out.push(box(64, 84, 250, 64, { title: "Entropy sensor", sub: ["scores the thought,", "5 sources"] }));
  out.push(arrow(uid, "M189 149V167"));
  out.push(box(64, 168, 250, 64, { title: "Controller", sub: ["3 decisions: early stop,", "strategy switch, tool redirect"] }));
  out.push(arrow(uid, "M189 233V251"));
  out.push(box(64, 252, 250, 64, { title: "Decisions", sub: ["ReactiveDecision event,", "kept for the exit gate"] }));
  out.push(arrow(uid, "M189 317V335"));
  out.push(box(64, 336, 250, 60, { title: "Exit gate", sub: ["an early-stop decision", "ends the loop"], kind: "gate" }));
  out.push(box(64, 424, 250, 56, { title: "Calibration store", sub: "SQLite, thresholds per model", kind: "ghost" }));
  out.push(arrow(uid, "M63 452H24V116H61"));
  out.push(label(8, 504, "After each run, the store is updated from"), label(8, 521, "its entropy scores; a drift emits"), label(8, 538, "CalibrationDrift."));
  return { w: 330, h: 552, body: out.join("") };
}

export const rcControlFlow = {
  name: "rc-control-flow",
  title: "Reactive Intelligence control flow",
  desc:
    "After every kernel iteration the reactive observer runs the entropy sensor, which scores the thought from five sources and reads thresholds from the calibration store. " +
    "The controller evaluates the entropy history and makes decisions: early stop, strategy switch, tool-failure redirect. " +
    "Decisions are published as events and kept for the exit gate, which ends the loop on an early-stop decision.",
  caption: "The sensor scores, the controller decides, the exit gate acts. Calibration keeps the thresholds fitted to the model.",
  motion: false,
  wide,
  narrow,
  text: {
    intro: "After every kernel iteration, the reactive observer runs this pipeline:",
    ordered: true,
    items: [
      `The entropy sensor scores the latest thought from five sources: ${ENTROPY_SOURCES.join(", ")}. The score is appended to the entropy history.`,
      "The sensor reads its thresholds for the model from the calibration store (SQLite-backed). Without calibration data it uses defaults.",
      {
        text: "The controller evaluates the entropy history and can make three decisions:",
        children: CONTROLLER_DECISIONS.map((d) => `\`${d}\``),
      },
      "Decisions are published as `ReactiveDecision` events and kept for the exit gate. An `early-stop` decision lets the exit gate end the loop.",
    ],
    outro: ["After each run, the calibration store is updated from the run's entropy scores (by the learning engine and by a `TaskCompleted` subscriber); a drift emits `CalibrationDrift`."],
  } satisfies TextForm,
};
