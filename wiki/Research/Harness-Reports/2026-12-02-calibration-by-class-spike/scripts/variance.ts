// Read-only variance scan: shipped calibrations + local observations (aggregate only).
// Usage (from the repo root):
//   curl -s localhost:11434/api/tags > /tmp/tags.json   # metadata listing only, no inference
//   bun wiki/Research/Harness-Reports/2026-12-02-calibration-by-class-spike/scripts/variance.ts /tmp/tags.json
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const R = process.cwd();
const { deriveActOrAnswer, OVERRIDE_THRESHOLD } = await import(`${R}/packages/reactive-intelligence/src/calibration/observations-merge.ts`);
const { resolveCapability } = await import(`${R}/packages/llm-provider/src/index.ts`);
const tagsPath = process.argv[2];

const arch = new Map<string, string>();
if (tagsPath && fs.existsSync(tagsPath)) {
  const tags = JSON.parse(fs.readFileSync(tagsPath, "utf8")).models as Array<{ name: string; details?: { family?: string } }>;
  for (const m of tags) {
    arch.set(m.name, m.details?.family ?? "?");
    if (m.name.endsWith(":latest")) arch.set(m.name.replace(/:latest$/, ""), m.details?.family ?? "?");
  }
}

const shippedDir = `${R}/packages/llm-provider/src/calibrations`;
const shipped = new Map<string, Record<string, unknown>>();
for (const f of fs.readdirSync(shippedDir)) {
  if (f === "tokenizer-factors.json" || !f.endsWith(".json")) continue;
  const j = JSON.parse(fs.readFileSync(path.join(shippedDir, f), "utf8"));
  shipped.set(j.modelId, j);
}

const provGuess = (id: string): string =>
  id.startsWith("claude") ? "anthropic" : id.startsWith("gemini") ? "gemini" : id.startsWith("gpt-") && !id.startsWith("gpt-oss") ? "openai" : id.startsWith("grok") ? "xai" : "ollama";
const tierOf = (id: string): string => {
  try { const c = resolveCapability(provGuess(id), id); return c.source === "fallback" ? `${c.tier}?` : c.tier; } catch { return "?"; }
};

const obsDir = path.join(os.homedir(), ".reactive-agents", "observations");
const SKIP = new Set(["test", "test-model", "m", "m1", "m2", "other", "sentinel-model"]);
type Row = Record<string, string | number>;
const obsRows: Row[] = [];
for (const f of fs.existsSync(obsDir) ? fs.readdirSync(obsDir) : []) {
  if (!f.endsWith(".json")) continue;
  const key = f.replace(/\.json$/, "");
  if (SKIP.has(key)) continue;
  const j = JSON.parse(fs.readFileSync(path.join(obsDir, f), "utf8"));
  const runs = j.runs as Array<Record<string, unknown> & { parallelTurnCount: number; dialect: string; classifierRequired: string[]; classifierActuallyCalled: string[] }>;
  const n = runs.length;
  if (n === 0) continue;
  const par = runs.filter((r) => r.parallelTurnCount > 0).length / n;
  const fp = runs.filter((r) => r.classifierRequired.length > 0 && r.classifierRequired.some((t) => !new Set(r.classifierActuallyCalled).has(t))).length / n;
  const counted = runs.filter((r) => typeof r.noCallStallTurns === "number");
  const s = (k: string) => counted.reduce((a, r) => a + ((r[k] as number) ?? 0), 0);
  const unforced = s("unforcedToolWorkTurns"), stalls = s("noCallStallTurns"), forced = s("forcedCalls");
  const id = j.modelId as string;
  obsRows.push({
    model: id, arch: arch.get(id) ?? "-", tier: tierOf(id), runs: n,
    parRate: +par.toFixed(2), clsFP: +fp.toFixed(2),
    stallRate: unforced ? +(stalls / unforced).toFixed(3) : "-", unforced, forced,
    learnedActOrAnswer: deriveActOrAnswer(runs as never, undefined) ?? "-",
    nonNoneDialectRuns: runs.filter((r) => r.dialect !== "none").length,
  });
}
console.log("OVERRIDE_THRESHOLD", OVERRIDE_THRESHOLD);
console.table(obsRows);
console.table([...shipped.values()].map((j) => ({
  model: j.modelId as string, arch: arch.get(j.modelId as string) ?? "-", tier: tierOf(j.modelId as string),
  steering: j.steeringCompliance as string, parallel: j.parallelCallCapability as string, obs: j.observationHandling as string,
  attention: j.systemPromptAttention as string, chars: j.optimalToolResultChars as number, dialect: (j.toolCallDialect as string) ?? "(absent)",
  actOrAnswer: (j.actOrAnswer as string) ?? "-", runs: j.runsAveraged as number,
})));
