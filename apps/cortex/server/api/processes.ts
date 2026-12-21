/**
 * REST endpoints for inspecting and controlling background processes tracked by Cortex.
 *
 * - `GET /api/processes` — list active & recent background processes
 * - `GET /api/processes/:id/output` — fetch bounded stdout/stderr tail
 * - `POST /api/processes/:id/stop` — stop a running process cleanly
 */
import { Elysia } from "elysia";
import type {
  BackgroundProcessRegistry,
  ProcessListFilter,
} from "../services/background-process-registry.js";

function parseTailLines(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 200) : undefined;
}

export const processesRouter = (registry: BackgroundProcessRegistry) =>
  new Elysia({ prefix: "/api/processes" })
    .get("/", async ({ query }) => {
      const q = query as Record<string, string | undefined>;
      const filter: ProcessListFilter = {
        ...(q.status === "running" || q.status === "all" ? { status: q.status } : {}),
        ...(q.sessionId ? { sessionId: q.sessionId } : {}),
        ...(q.botId ? { botId: q.botId } : {}),
        ...(q.runId ? { runId: q.runId } : {}),
      };
      const processes = await registry.list(filter);
      const runningCount = processes.filter((p) => p.status === "running").length;
      return { processes, runningCount };
    })
    .get("/:id/output", async ({ params, query, set }) => {
      const q = query as Record<string, string | undefined>;
      const tailLines = parseTailLines(q.tailLines);
      const output = await registry.getOutput(params.id, tailLines);
      if (!output) {
        set.status = 404;
        return { error: "Process not found" };
      }
      return output;
    })
    .post("/:id/stop", async ({ params, set }) => {
      const result = await registry.stop(params.id);
      if (!result.found) {
        set.status = 404;
        return { error: "Process not found" };
      }
      return {
        ok: true,
        processId: result.processId,
        stopped: result.stopped,
        ...(result.status !== undefined ? { status: result.status } : {}),
        ...(result.message !== undefined ? { message: result.message } : {}),
      };
    });
