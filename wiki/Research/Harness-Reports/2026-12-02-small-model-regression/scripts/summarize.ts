/**
 * summarize.ts: tally probe results (results.jsonl) per label x arm x model.
 *
 * Usage: bun summarize.ts <results.jsonl> [more.jsonl ...]
 * A write-arm cell passes when the run did not fail AND the requested write
 * succeeded; the no-tools cell passes when the run did not fail and answered.
 * Also reports: failed-with-write (write landed, run still failed), silent
 * non-write (run succeeded, write never landed), mean tokens, validation errors.
 */
import { readFileSync } from "node:fs";

interface Row {
  label: string; arm: string; model: string; failed?: boolean; crashed?: boolean;
  writeOk?: boolean; writeAttempts?: number; tokens?: number; steps?: number;
  mockErrors?: string[]; answerChars?: number; loopStop?: { reason?: string }; error?: string;
}
const rows: Row[] = process.argv.slice(2).flatMap((f) =>
  readFileSync(f, "utf8").split("\n").filter((l) => l.trim().length > 0).map((l) => JSON.parse(l) as Row),
);
const key = (r: Row): string => `${r.label} | ${r.arm} | ${r.model}`;
const groups = new Map<string, Row[]>();
for (const r of rows) groups.set(key(r), [...(groups.get(key(r)) ?? []), r]);

console.log("label | arm | model | pass/n | failed | silent-non-write | write-landed-but-failed | write attempts | validation errors | mean tokens | endings");
for (const [k, rs] of [...groups.entries()].sort()) {
  // Plan posture: the plan is the deliverable and writes are forbidden; pass = not failed, no write.
  const planArm = rs[0]!.arm.startsWith("plan-");
  const writeArm = !rs[0]!.arm.startsWith("notools") && !planArm;
  const pass = rs.filter((r) =>
    !r.crashed && !r.failed && (planArm ? r.writeOk !== true : writeArm ? r.writeOk === true : (r.answerChars ?? 0) > 200),
  ).length;
  const failed = rs.filter((r) => r.failed || r.crashed).length;
  const silent = writeArm ? rs.filter((r) => !r.failed && !r.crashed && r.writeOk !== true).length : 0;
  const landedFailed = rs.filter((r) => r.failed && r.writeOk === true).length;
  const attempts = rs.reduce((s, r) => s + (r.writeAttempts ?? 0), 0);
  const verr = rs.reduce((s, r) => s + (r.mockErrors?.length ?? 0), 0);
  const tok = Math.round(rs.reduce((s, r) => s + (r.tokens ?? 0), 0) / rs.length);
  const endings = rs.map((r) => (r.crashed ? "crash" : r.failed ? (r.loopStop?.reason ?? "failed") : "ok")).join(",");
  console.log(`${k} | ${pass}/${rs.length} | ${failed} | ${silent} | ${landedFailed} | ${attempts} | ${verr} | ${tok} | ${endings}`);
}
