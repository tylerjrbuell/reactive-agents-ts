// Preload for fork-replay.ts (bun --preload): registers the gemma4:e4b and qwen3:14b
// tiers in the exported H3_TIERS before fork-replay reads it, as run-h3-extra.ts does
// for run-h3. No src edit.
import { H3_TIERS } from "../../../../../packages/benchmarks/src/h3/run-h3.ts"
for (const m of ["gemma4:e4b", "qwen3:14b"]) H3_TIERS[m] = { id: m, provider: "ollama", model: m, contextTier: "local" }
