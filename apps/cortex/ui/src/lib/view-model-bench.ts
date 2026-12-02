// apps/cortex/ui/src/lib/view-model-bench.ts
/**
 * Scroll-performance benchmark of the pure view-models on a long run.
 * Run: `bun run apps/cortex/ui/src/lib/view-model-bench.ts [loops]`. Prints time and
 * heap per step. Not a test (no `.test.ts` suffix); the budget tests are the gate.
 */
import { get, writable } from "svelte/store";
import { createTimelineStore } from "./stores/timeline-store.js";
import { buildCallInspections, diffCalls, previousComparable, tracedEventsOf } from "./llm-call-inspection.js";
import { attributeContext, contextFindings, contextTimeline } from "./context-attribution.js";
import { largeRun, runStateOf } from "./large-run-fixture.js";
import { eventDedupeKey } from "./event-key.js";
import { flattenTimeline } from "./timeline-items.js";
import { registerSvelteLoader, renderComponent } from "./components/kit/test-render.js";
import { createRawSnippet } from "svelte";
import { render } from "svelte/server";
import { join } from "node:path";

const loops = Number(process.argv[2] ?? 30);
const events = largeRun({ loops });
const heap = (): number => {
  Bun.gc(true);
  return process.memoryUsage().heapUsed / 1e6;
};
const time = <T>(label: string, n: number, f: () => T): T => {
  f();
  const t0 = performance.now();
  let r!: T;
  for (let i = 0; i < n; i += 1) r = f();
  console.log(`${label.padEnd(44)} ${((performance.now() - t0) / n).toFixed(2)} ms`);
  return r;
};

const rawBytes = events.reduce((a, e) => a + JSON.stringify(e.payload).length, 0);
console.log(`events=${events.length} raw payload=${(rawBytes / 1e6).toFixed(2)} MB`);
const h0 = heap();
const run = writable(runStateOf(events));
const store = createTimelineStore(run);
const groups = time("timeline build (full run)", 5, () => get(store));
const rows = groups.flatMap((g) => g.rows);
console.log(`rows=${rows.length} groups=${groups.length} heap retained by timeline rows ~${(heap() - h0).toFixed(1)} MB`);
const traced = tracedEventsOf(groups);
const calls = time("buildCallInspections", 5, () => buildCallInspections(traced));
time("tracedEventsOf", 5, () => tracedEventsOf(groups));
time("diffCalls (all calls)", 5, () => calls.map((c, i) => diffCalls(previousComparable(calls, i), c)));
time("contextTimeline", 5, () => contextTimeline(calls, 200000, undefined));
time("contextFindings", 5, () => contextFindings(calls, 200000, undefined));
const last = calls.at(-1);
if (last) time("attributeContext (one call)", 5, () => attributeContext(last, 200000, undefined));

// Live run: one event lands, the whole timeline and (drawer open) the inspections rebuild.
const half = events.slice(0, Math.floor(events.length / 2));
const live = writable(runStateOf(half));
const liveStore = createTimelineStore(live);
const liveRows = get(liveStore);
let drawerOpen = false;
for (const open of [false, true]) {
  drawerOpen = open;
  const t0 = performance.now();
  const ticks = 50;
  for (let i = 0; i < ticks; i += 1) {
    const next = events[half.length + i];
    if (next) live.update((s) => ({ ...s, events: [...s.events, next] }));
    const g = get(liveStore);
    if (drawerOpen) buildCallInspections(tracedEventsOf(g));
  }
  console.log(`live tick (drawer ${open ? "open  " : "closed"}), ${liveRows.length} rows at start`.padEnd(44), `${((performance.now() - t0) / 50).toFixed(2)} ms/event`);
}

// Dedupe-key retention: the old key held the whole payload JSON per event.
const oldKeys = events.reduce((a, e) => a + `${e.ts}|${e.type}|${JSON.stringify(e.payload)}`.length, 0);
const newKeys = events.reduce((a, e) => a + eventDedupeKey(e).length, 0);
console.log(`dedupe keys retained: old ${(oldKeys / 1e6).toFixed(2)} MB chars, new ${(newKeys / 1e6).toFixed(4)} MB chars`);

// DOM proxy: SSR bytes + elements of every Timeline row (old) vs the windowed list (new).
const dir = join(import.meta.dir, "components");
const strip = (h: string): string => h.replace(/<!--[^]*?-->/g, "");
const els = (h: string): number => (h.match(/<[a-z]/g) ?? []).length;
let oldBytes = 0;
let oldEls = 0;
for (const r of rows) {
  const h = strip(await renderComponent(join(dir, "TimelineRow.svelte"), { row: r, expanded: false, onToggle: () => {} }));
  oldBytes += h.length;
  oldEls += els(h);
}
const snip = createRawSnippet((it: () => { key: string }) => ({ render: () => `<button>${it().key}</button>` }));
registerSvelteLoader();
const { VirtualList } = await import("@reactive-agents/svelte/components");
const w = strip(render(VirtualList, { props: { items: flattenTimeline(groups), label: "x", item: snip } }).body);
console.log(`Timeline DOM (collapsed rows): old ${rows.length} rows, ${oldEls} elements, ${(oldBytes / 1e3).toFixed(0)} KB | windowed ${(w.match(/role="listitem"/g) ?? []).length} rows, ${els(w)} elements, ${(w.length / 1e3).toFixed(1)} KB`);
