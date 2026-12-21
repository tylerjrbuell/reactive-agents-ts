import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  allowedChildPostures,
  compactModelBadge,
  formatWorkerElapsed,
  slugifyWorkerName,
  workerBreadcrumbText,
  workerStatusLabel,
  workerStatusTone,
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
    expect(allowedChildPostures("explicit")).toEqual(["read-only", "explicit"]);
    expect(allowedChildPostures("auto")).toEqual(["read-only", "explicit", "auto"]);

    expect(workerStatusLabel("running")).toBe("Running");
    expect(workerStatusTone("running")).toBe("accent");
    expect(workerStatusTone("completed")).toBe("ok");
    expect(workerStatusTone("failed")).toBe("bad");
    expect(workerStatusTone("waiting")).toBe("warn");
    expect(workerStatusTone("stopped")).toBe("neutral");
    expect(workerBreadcrumbText("Alpha Bot", "pr-reviewer")).toBe("Alpha Bot / pr-reviewer");
  });

  it("renders collapsible Bot -> Home Chat -> worker tree in AutonomicsSidebarList without native select/title", () => {
    const sidebar = readFileSync(resolve(COMPONENTS_DIR, "AutonomicsSidebarList.svelte"), "utf8");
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
    expect(workersSection).not.toMatch(/<select[\s>]/);
    expect(workersSection).not.toMatch(/<[a-z][a-z0-9-]*\b[^>]*\btitle=/);
  });
});
