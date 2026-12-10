// P7 scorer. Run from the repo root:
//   bun wiki/Research/Harness-Reports/2026-12-10-p7-diagnose-cause-accuracy/scripts/score.ts
// Classifies every case in ../sample.json with `analyzeCause` (what
// `rax-diagnose cause <path>` does for a single-run file) and scores it against
// ../labels.json with the report's rule 5 (exact / partial / none / wrong).
// Home cases (`~/...`) are read from this machine and skipped when pruned.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { analyzeCause, loadTrace } from "../../../../../packages/trace/src/index.ts";

const DIR = join(import.meta.dir, "..");
const sample = JSON.parse(readFileSync(join(DIR, "sample.json"), "utf8")) as { i: number; path: string }[];
const labels = (JSON.parse(readFileSync(join(DIR, "labels.json"), "utf8")) as {
  cases: { i: number; set: string; runId: string; primary: string; co?: string; tag: string }[];
}).cases;

const FAMILIES: Record<string, readonly string[]> = {
  A: ["provider-error", "timeout", "user-stop", "aborted", "paused", "incomplete-trace", "budget-cap", "strategy-error"],
  B: ["never-engaged", "satisfiability-abstain", "plan-posture-veto"],
  C: ["tool-protocol", "tool-failure", "wrong-tool-arg"],
  D: ["stall-after-work", "stall-no-progress", "loop-after-work", "bookkeeping-loop"],
  E: ["verifier-reject", "terminal-mislabel", "wrong-answer", "ungrounded-success", "success-with-warning"],
};
const family = new Map(Object.entries(FAMILIES).flatMap(([f, cs]) => cs.map((c) => [c, f] as const)));

const wilson = (k: number, n: number): [number, number] => {
  if (n === 0) return [0, 0];
  const z = 1.96, p = k / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n);
  const w = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [(c - w) / d, (c + w) / d];
};
const fmt = (k: number, n: number): string => {
  const [lo, hi] = wilson(k, n);
  return `${k}/${n} = ${((100 * k) / n).toFixed(0)}% [${(100 * lo).toFixed(0)}, ${(100 * hi).toFixed(0)}]`;
};

type Row = { i: number; set: string; primary: string; tag: string; got: string; score: string };
const rows: Row[] = [];
for (const l of labels) {
  const rel = sample.find((s) => s.i === l.i)!.path;
  const path = rel.startsWith("~/") ? join(homedir(), rel.slice(2)) : rel;
  if (!existsSync(path)) { console.log(`#${l.i} missing (pruned?): ${rel}`); continue; }
  const a = analyzeCause(await loadTrace(path));
  const score =
    l.primary === "exclude" ? "excluded"
    : a.cause === l.primary ? "exact"
    : a.cause === l.co || (family.get(a.cause) !== undefined && family.get(a.cause) === family.get(l.primary)) ? "partial"
    : a.cause === "unexplained" || a.cause === "undetermined" || (a.cause === "none" && l.primary !== "none") ? "none"
    : "wrong";
  rows.push({ i: l.i, set: l.set, primary: l.primary, tag: l.tag, got: a.cause, score });
  console.log(`${String(l.i).padStart(2)} ${l.set.padEnd(6)} ${l.runId} label=${l.primary}${l.co ? `/${l.co}` : ""} got=${a.cause}${a.subCause ? `:${a.subCause}` : ""} (${a.confidence}) ${score}`);
}
const scored = rows.filter((r) => r.score !== "excluded" && r.set !== "golden");
const count = (s: string, rs: readonly Row[] = scored): number => rs.filter((r) => r.score === s).length;
const inferred = scored.filter((r) => r.tag === "inferred");
const golden = rows.filter((r) => r.set === "golden");
console.log(`\nscored=${scored.length} excluded=${count("excluded", rows)}`);
console.log(`exact ${fmt(count("exact"), scored.length)}`);
console.log(`exact+partial ${fmt(count("exact") + count("partial"), scored.length)}`);
console.log(`none ${fmt(count("none"), scored.length)}`);
console.log(`wrong ${fmt(count("wrong"), scored.length)}`);
console.log(`inferred exact ${fmt(count("exact", inferred), inferred.length)}`);
console.log(`golden controls ok (none|success-with-warning): ${golden.filter((r) => r.got === "none" || r.got === "success-with-warning").length}/${golden.length}`);
for (const c of [...new Set([...scored.map((r) => r.primary), ...scored.map((r) => r.got)])].sort()) {
  const ln = scored.filter((r) => r.primary === c).length, pn = scored.filter((r) => r.got === c).length;
  const tp = scored.filter((r) => r.primary === c && r.got === c).length;
  console.log(`${c.padEnd(24)} recall ${ln ? `${tp}/${ln}` : "-"}  precision ${pn ? `${tp}/${pn}` : "-"}`);
}
