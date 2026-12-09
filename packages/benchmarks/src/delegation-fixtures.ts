// Shared fixtures for the sub-agent delegation probes (`subagent-charter-ablation.ts`,
// `background-spawn-probe.ts`). An arm comparison across the two probes only holds while the
// scripted notes, tool, run limits and trace reading stay equal, so they live here once.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { defineTool } from "@reactive-agents/tools";

/** Kernel iteration cap for the root run of a delegation probe. */
export const MAX_ITERATIONS = 14;
/** Sampling temperature for every delegation probe run. */
export const TEMPERATURE = 0.7;
/** Wall-clock cap for one probe run, in ms. */
export const RUN_TIMEOUT_MS = 300_000;

/** Scripted notes. Every graded value is a sentinel that exists only here. */
export const NOTES: Readonly<Record<string, readonly string[]>> = {
  "tidal energy": ["installed capacity 531 MW", "levelized cost 82 USD/MWh"],
  "kelp farming": ["harvest yield 47 t/ha", "carbon uptake 3.9 t CO2/ha/yr"],
  "geothermal heat": ["wellhead temperature 214 C", "plant uptime 91.7 %"],
};

/** Look up the scripted notes for one topic (substring match either way); says so when none exist. */
export const lookupNotes = (topic: string): string => {
  const key = topic.trim().toLowerCase();
  const hit = Object.entries(NOTES).find(([k]) => key.includes(k) || k.includes(key));
  return hit ? `Notes for ${hit[0]}: ${hit[1].join("; ")}.` : `No notes found for "${topic}".`;
};

/**
 * The `lookup-notes` tool over {@link NOTES}. `readOnly` declares it `mutatesExternalState: false`,
 * so a child spawned with `access: "read-only"` keeps it; left off, the tool is undeclared.
 */
export const makeLookupNotesTool = (opts: { readonly readOnly?: boolean } = {}) =>
  defineTool({
    name: "lookup-notes",
    description: "Look up the stored research notes for one topic. Returns the notes text, or says none were found.",
    input: Schema.Struct({ topic: Schema.String }),
    handler: async (a) => lookupNotes(a.topic),
    timeoutMs: 5_000,
    ...(opts.readOnly ? { mutatesExternalState: false } : {}),
  });

/** One parsed trace JSONL event. */
export type TraceEvent = Record<string, unknown>;

/** Plain-object guard (not an array, not null). */
export const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Read every JSONL event under a trace dir; skips blank and partial lines from an interrupted run. */
export function readTrace(dir: string): TraceEvent[] {
  const out: TraceEvent[] = [];
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as TraceEvent);
      } catch {
        // partial line from an interrupted run
      }
    }
  }
  return out;
}
