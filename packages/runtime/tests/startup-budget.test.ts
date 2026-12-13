// Run: bun test packages/runtime/tests/startup-budget.test.ts --timeout 60000
//
// Startup budget for agents-as-processes (v0.20 milestone item 3; report:
// wiki/Research/Harness-Reports/2026-11-30-startup-cost-budget.md). Every
// `rax serve` / process-contract agent pays cold start per process, so this
// pins time-to-first-event and peak RSS of a minimal test-provider agent,
// loaded from the BUILT facade (`packages/reactive-agents/dist`) the way an
// npm consumer loads it, under Node and Bun.
//
// Limits = measured median (2026-11-30, after the lazy MCP-server and
// OpenInference loads) x headroom. Time limits also scale by REPO_BUDGET_FACTOR
// (CI sets 3) so slow shared runners do not flake. RSS limits do not scale:
// memory does not depend on machine speed.
//
// RED-ON-CUT: set a limit below its measured value and the matching test fails
// with the measured number in the message (shown in the report).
//
// Needs a built dist (CI runs `bun run build` first). Without one the suite
// skips rather than measuring source.
import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../../..");
const ENTRY = join(REPO, "packages/reactive-agents/dist/index.js");
const PROBE = join(import.meta.dir, "fixtures/startup-probe.mjs");
const factor = Number(process.env.REPO_BUDGET_FACTOR ?? "1") || 1;
const HEADROOM = 1.5;

/** Measured medians, 5 runs each, 2026-11-30 (Bun 1.3.x, Node 24). */
const MEASURED = {
  bun: { firstEventMs: 371, maxRssMB: 268 },
  node: { firstEventMs: 519, maxRssMB: 248 },
} as const;

/** RSS headroom: covers runtime-version drift (CI pins Node 22, Bun 1.3.10). */
const RSS_HEADROOM = 1.4;

interface ProbeResult {
  readonly import: number;
  readonly build: number;
  readonly firstEvent: number;
  readonly run: number;
  readonly maxRssMB: number;
  readonly ok: boolean;
}

// Bun applies the repo's root tsconfig `paths` to files inside the repo, which
// would send dist's `@reactive-agents/*` imports back to `src`. An empty
// override tsconfig makes Bun resolve package exports (dist), like Node does.
const scratch = mkdtempSync(join(tmpdir(), "ra-startup-budget-"));
const noPaths = join(scratch, "tsconfig.json");
writeFileSync(noPaths, '{ "compilerOptions": {} }\n');
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const commandFor = (rt: "bun" | "node"): readonly string[] =>
  rt === "bun"
    ? ["bun", `--tsconfig-override=${noPaths}`, PROBE, ENTRY]
    : ["node", "--no-warnings", PROBE, ENTRY];

/** Run the probe `n` times in fresh processes; return the median sample. */
function medianProbe(rt: "bun" | "node", n = 3): ProbeResult {
  const runs: ProbeResult[] = [];
  for (let i = 0; i < n; i++) {
    const [cmd, ...args] = commandFor(rt);
    const proc = spawnSync(cmd!, args, { cwd: scratch, encoding: "utf8", timeout: 30_000 });
    const line = proc.stdout.split("\n").find((l) => l.startsWith("{"));
    expect(line, `${rt} probe printed no result (exit ${proc.status}): ${proc.stderr.slice(-1500)}`).toBeDefined();
    runs.push(JSON.parse(line!) as ProbeResult);
  }
  const median = (pick: (r: ProbeResult) => number): ProbeResult =>
    [...runs].sort((a, b) => pick(a) - pick(b))[Math.floor(runs.length / 2)]!;
  const byTime = median((r) => r.firstEvent);
  return { ...byTime, maxRssMB: median((r) => r.maxRssMB).maxRssMB };
}

// The timing ceilings catch large regressions, not a revert of one lazy load
// (the pre-change build measured Bun 505 ms, inside the 556 ms limit). This
// pin holds the specific wins: these modules load only when their feature is
// used, so no runtime source file may import them as a value at module scope.
// Under verbatimModuleSyntax any non-`import type` statement, even an unused
// one or `import { type X }`, survives the build and loads the module.
const LAZY_ONLY = [
  "@reactive-agents/mcp-server", // agent.serveMCP() (MCP v2 server, zod, jose)
  "@modelcontextprotocol/server", // agent.serveMCP({ transport: 'stdio' })
  "@reactive-agents/observe", // .withOpenInference() (OpenTelemetry trace SDK)
] as const;

describe("startup budget: optional stacks load lazily", () => {
  it("no runtime source file statically value-imports a lazy-only module", () => {
    const srcDir = resolve(import.meta.dir, "../src");
    const offenders: string[] = [];
    const files = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    for (const rel of files) {
      const text = readFileSync(join(srcDir, rel), "utf8");
      for (const m of text.matchAll(/^import\s+(?!type\b)[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
        const spec = m[1]!;
        if (LAZY_ONLY.some((mod) => spec === mod || spec.startsWith(`${mod}/`))) offenders.push(`${rel}: ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

const hasNode = spawnSync("node", ["--version"], { encoding: "utf8" }).status === 0;

describe.skipIf(!existsSync(ENTRY))("startup budget (built dist, minimal test-provider agent)", () => {
  for (const rt of ["bun", "node"] as const) {
    it.skipIf(rt === "node" && !hasNode)(`${rt}: time to first event and peak RSS stay within budget`, () => {
      const r = medianProbe(rt);
      const timeLimit = Math.round(MEASURED[rt].firstEventMs * HEADROOM * factor);
      const rssLimit = Math.round(MEASURED[rt].maxRssMB * RSS_HEADROOM);
      const measured = `${rt}: import ${r.import} ms, build ${r.build} ms, first event ${r.firstEvent} ms, peak RSS ${r.maxRssMB} MB`;
      expect(r.ok, measured).toBe(true);
      expect(r.firstEvent, `${measured}; limit ${timeLimit} ms`).toBeLessThan(timeLimit);
      expect(r.maxRssMB, `${measured}; limit ${rssLimit} MB`).toBeLessThan(rssLimit);
    }, 60_000);
  }
});
