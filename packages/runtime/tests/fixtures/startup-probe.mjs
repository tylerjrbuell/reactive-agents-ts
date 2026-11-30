// Startup probe for tests/startup-budget.test.ts. Plain ESM JavaScript so
// Node and Bun both run it as-is, with no TypeScript loader in the way.
//
// Usage: <node|bun> startup-probe.mjs <absolute path to reactive-agents dist/index.js>
//
// Imports the built facade, builds a minimal test-provider agent, runs it
// once and prints one JSON line. Times are milliseconds from process start
// (performance.now() counts from the time origin), so `firstEvent` includes
// runtime boot, the import, the build and the run up to the first event.
// `maxRssMB` is peak resident memory for the whole process.
import { readFileSync } from "node:fs";

const entry = process.argv[2];
const t0 = performance.now();
const mod = await import(entry);
const tImport = performance.now();
const agent = await mod.ReactiveAgents.create()
  .withName("startup-probe")
  .withProvider("test")
  .withTestScenario([{ text: "done" }])
  .build();
const tBuild = performance.now();
let tFirst = -1;
await agent.subscribe(() => {
  if (tFirst < 0) tFirst = performance.now();
});
const result = await agent.run("say done");
const tRun = performance.now();
await agent.dispose();

// Peak RSS of this process image. On Linux, getrusage's ru_maxrss survives
// fork and exec, so a child spawned from a 400 MB test runner reports the
// runner's peak; VmHWM in /proc/self/status belongs to this address space
// only. Other platforms fall back to ru_maxrss.
const peakRssKB = () => {
  try {
    const hwm = /^VmHWM:\s+(\d+)\s+kB/m.exec(readFileSync("/proc/self/status", "utf8"));
    if (hwm) return Number(hwm[1]);
  } catch {
    // not Linux: fall through
  }
  return process.resourceUsage().maxRSS;
};
console.log(
  JSON.stringify({
    import: Math.round(tImport - t0),
    build: Math.round(tBuild - tImport),
    firstEvent: Math.round(tFirst),
    run: Math.round(tRun - tBuild),
    maxRssMB: Math.round(peakRssKB() / 1024),
    ok: result.success === true,
  }),
);
process.exit(0);
