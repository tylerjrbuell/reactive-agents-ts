import { foldToolEvidence } from "../packages/reasoning/src/kernel/capabilities/verify/requirement-state.js";
const empty = { successfulCounts: {}, attemptedCounts: {}, permanentlyFailed: [], substantive: false, seeded: false };
const ev = foldToolEvidence(empty as never, [
  { kind: "tool-result", iteration: 3, success: false, preview: "Not done yet — missing steps", toolName: "system", stepId: "s", seq: 1 },
] as never);
console.log(`R3 system-booked-as-failed-tool: ${ev.permanentlyFailed.includes("system") ? "RED" : "GREEN"} permanentlyFailed=${JSON.stringify(ev.permanentlyFailed)}`);
