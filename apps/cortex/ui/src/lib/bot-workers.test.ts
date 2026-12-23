import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  allowedChildPostures,
  archiveBotWorkerApi,
  clearCompletedWorkersApi,
  compactModelBadge,
  formatWorkerElapsed,
  isWorkerClearable,
  partitionVisibleWorkers,
  slugifyWorkerName,
  workerBreadcrumbText,
  workerStatusLabel,
  workerStatusTone,
  type BotWorkerRecord,
} from "./bot-workers.js";

const COMPONENTS_DIR = resolve(import.meta.dir, "components/autonomics");

describe("bot-workers UI helpers (Item 179)", () => {
  it("slugifies worker names cleanly", () => {
    expect(slugifyWorkerName("PR Reviewer #1")).toBe("pr-reviewer-1");
    expect(slugifyWorkerName("  Log_Analyzer  ")).toBe("log_analyzer");
    expect(slugifyWorkerName("!!!")).toBe("");
  });

  it("formats compact model badges and elapsed times", () => {
    expect(compactModelBadge("anthropic", "claude-sonnet-4-20250514")).toBe("sonnet-4");
    expect(compactModelBadge("ollama", "qwen3:8b")).toBe("qwen3:8b");
    expect(compactModelBadge("openai", null)).toBe("openai");
    expect(formatWorkerElapsed(100_000, 100_000 + 45_000)).toBe("45s");
    expect(formatWorkerElapsed(100_000, 100_000 + 5 * 60_000)).toBe("5m");
    expect(formatWorkerElapsed(100_000, 100_000 + 2 * 3_600_000)).toBe("2h");
  });

  it("computes monotonic child postures and worker status badges", () => {
    expect(allowedChildPostures("read-only")).toEqual(["read-only"]);
    expect(allowedChildPostures("require-approval")).toEqual(["read-only", "require-approval"]);
    expect(allowedChildPostures("edits-only")).toEqual(["read-only", "require-approval", "edits-only", "explicit"]);
    expect(allowedChildPostures("explicit")).toEqual(["read-only", "require-approval", "edits-only", "explicit"]);
    expect(allowedChildPostures("auto")).toEqual(["read-only", "require-approval", "edits-only", "explicit", "auto"]);
    expect(allowedChildPostures("answer-for-me")).toEqual([
      "read-only",
      "require-approval",
      "edits-only",
      "explicit",
      "auto",
      "answer-for-me",
    ]);

    expect(workerStatusLabel("running")).toBe("Running");
    expect(workerStatusTone("running")).toBe("accent");
    expect(workerStatusTone("completed")).toBe("ok");
    expect(workerStatusTone("failed")).toBe("bad");
    expect(workerStatusTone("waiting")).toBe("warn");
    expect(workerStatusTone("stopped")).toBe("neutral");
    expect(workerBreadcrumbText("Alpha Bot", "pr-reviewer")).toBe("Alpha Bot / pr-reviewer");
  });

  it("renders collapsible Bot -> Home Chat -> worker tree in AutonomicsSidebarList without native select/title", () => {
    const sidebar =
      readFileSync(resolve(COMPONENTS_DIR, "AutonomicsSidebarList.svelte"), "utf8") +
      "\n" +
      readFileSync(resolve(COMPONENTS_DIR, "AutonomicsSidebarWorkers.svelte"), "utf8");
    expect(sidebar).toContain("Home Chat");
    expect(sidebar).toContain("workerId=");
    expect(sidebar).toContain("sidebar-worker-toggle-");
    expect(sidebar).toContain("sidebar-worker-row-");
    expect(sidebar).not.toMatch(/<select[\s>]/);
    expect(sidebar).not.toMatch(/<[a-z][a-z0-9-]*\b[^>]*\btitle=/);
  });

  it("wires worker drill-in breadcrumb, Stop/Resume controls, and Spawn worker trigger in workspace components", () => {
    const header = readFileSync(resolve(COMPONENTS_DIR, "BotWorkspaceHeader.svelte"), "utf8");
    expect(header).toContain("worker-breadcrumb");
    expect(header).toContain("worker-stop-resume-btn");

    const homeTab = readFileSync(resolve(COMPONENTS_DIR, "BotHomeChatTab.svelte"), "utf8");
    expect(homeTab).toContain("activeWorker");

    const workersSection = readFileSync(resolve(COMPONENTS_DIR, "BotWorkersSection.svelte"), "utf8");
    expect(workersSection).toContain("Spawn worker");
    expect(workersSection).toContain("workers-clear-completed-btn");
    expect(workersSection).toContain("overview-archive-worker-");
    expect(workersSection).not.toMatch(/<select[\s>]/);
    expect(workersSection).not.toMatch(/<[a-z][a-z0-9-]*\b[^>]*\btitle=/);

    const workspace = readFileSync(resolve(COMPONENTS_DIR, "BotWorkspace.svelte"), "utf8");
    expect(workspace).toContain("activeWorker === null");
  });

  it("caps completed workers to 4 by default with Show N older, hover archive, Clear completed, and Home Chat fallback", async () => {
    const mkWorker = (i: number, status: BotWorkerRecord["status"]): BotWorkerRecord => ({
      id: `wrk_${i}`,
      parentBotId: "bot-1",
      name: `Worker ${i}`,
      slug: `worker-${i}`,
      sessionId: `sess_${i}`,
      status,
      provider: "ollama",
      model: "mimo-v2.6:latest",
      toolPosture: "read-only",
      costUsd: 0,
      createdAt: 1000 + i,
      lastActiveAt: 2000 + i,
    });

    const workers: BotWorkerRecord[] = [
      mkWorker(1, "running"),
      mkWorker(2, "completed"),
      mkWorker(3, "completed"),
      mkWorker(4, "failed"),
      mkWorker(5, "completed"),
      mkWorker(6, "stopped"),
      mkWorker(7, "idle"),
    ];

    const capped = partitionVisibleWorkers(workers);
    expect(capped.activeCount).toBe(1);
    expect(capped.clearableCount).toBe(6);
    expect(capped.visible.map((w) => w.id)).toEqual(["wrk_1", "wrk_2", "wrk_3", "wrk_4", "wrk_5"]);
    expect(capped.hiddenCount).toBe(2);

    const expanded = partitionVisibleWorkers(workers, { showAll: true });
    expect(expanded.visible.length).toBe(7);
    expect(expanded.hiddenCount).toBe(0);

    expect(isWorkerClearable(workers[0]!)).toBe(false);
    expect(isWorkerClearable(workers[1]!)).toBe(true);
    expect(isWorkerClearable(workers[3]!)).toBe(true);

    // Verify HTTP client endpoints
    const calls: string[] = [];
    const fakeFetch = async (input: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${input}`);
      if (input.endsWith("/archive")) {
        return new Response(JSON.stringify({ archived: true, id: "wrk_2", archivedAt: 9999 }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({ botId: "bot-1", clearedCount: 5, clearedIds: ["wrk_3", "wrk_4", "wrk_5", "wrk_6", "wrk_7"] }),
        { status: 200 },
      );
    };

    const arch = await archiveBotWorkerApi("bot-1", "wrk_2", "http://localhost:4321", fakeFetch);
    expect(arch.ok).toBe(true);
    const clr = await clearCompletedWorkersApi("bot-1", "http://localhost:4321", fakeFetch);
    expect(clr.ok && clr.data.clearedCount === 5).toBe(true);
    expect(calls).toEqual([
      "POST http://localhost:4321/api/autonomics/bot-1/workers/wrk_2/archive",
      "POST http://localhost:4321/api/autonomics/bot-1/workers/clear-completed",
    ]);

    // Verify AutonomicsSidebarList + AutonomicsSidebarWorkers wire Show N older, hover dismiss, Clear completed, and Home Chat fallback
    const sidebar =
      readFileSync(resolve(COMPONENTS_DIR, "AutonomicsSidebarList.svelte"), "utf8") +
      "\n" +
      readFileSync(resolve(COMPONENTS_DIR, "AutonomicsSidebarWorkers.svelte"), "utf8");
    expect(sidebar).toContain("sidebar-show-older-");
    expect(sidebar).toContain("sidebar-archive-worker-");
    expect(sidebar).toContain("sidebar-clear-completed-");
    expect(sidebar).toContain("onSelect?.(botId, null)");
    expect(sidebar).toContain('use:tooltip={"Archive worker"}');
  });
});
