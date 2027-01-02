// Run: bun test packages/tools/tests/completion-gaps.test.ts --timeout 15000
//
// detectCompletionGaps must only flag a verb→tool gap for a tool the agent
// ACTUALLY HAS. Root fix 2026-08-06: a task saying "look up" on an agent with no
// web-search tool used to block final-answer forever on an unsatisfiable phantom
// requirement — the model finishes, the gate refuses, it stalls, and the harness
// ships a fabricated deliverable (observed on Gemini native-FC).
import { describe, it, expect } from "bun:test";
import { detectCompletionGaps } from "../src/skills/completion-gaps.js";

const TASK = "Use get_fact to look up the sky, then tell me the fact.";

describe("detectCompletionGaps — verb→tool gaps only for AVAILABLE tools", () => {
  it("does NOT flag web-search when the agent has no such tool (phantom requirement)", () => {
    const gaps = detectCompletionGaps(
      TASK,
      new Set(["get_fact"]),
      [{ name: "get_fact" }], // web-search NOT available
    );
    expect(gaps).toEqual([]);
  });

  it("DOES flag web-search when it IS available but was not called", () => {
    const gaps = detectCompletionGaps(
      TASK,
      new Set(["get_fact"]),
      [{ name: "get_fact" }, { name: "web-search" }], // available, unused
    );
    expect(gaps.length).toBe(1);
    expect(gaps[0]).toContain("web-search");
  });

  it("does NOT flag web-search when it IS available AND was called", () => {
    const gaps = detectCompletionGaps(
      TASK,
      new Set(["get_fact", "web-search"]),
      [{ name: "get_fact" }, { name: "web-search" }],
    );
    expect(gaps).toEqual([]);
  });
});

describe("detectCompletionGaps — specialized/MCP search, lookup, query, list, get, fetch tools satisfy web-search", () => {
  const AIRBNB_TASK = "Look up Airbnb listings in Kalamazoo, MI for 2 guests next weekend.";

  it("subagent without web-search using airbnb/airbnb_search on 'Look up Airbnb listings...' has 0 gaps", () => {
    const gaps = detectCompletionGaps(
      AIRBNB_TASK,
      new Set(["airbnb/airbnb_search", "airbnb/airbnb_listing_details"]),
      [{ name: "airbnb/airbnb_search" }, { name: "airbnb/airbnb_listing_details" }],
      [
        { type: "action", content: "airbnb/airbnb_search({})", metadata: { toolCall: { name: "airbnb/airbnb_search" } } },
        {
          type: "observation",
          content: "Found 5 listings",
          metadata: { observationResult: { toolName: "airbnb/airbnb_search", success: true } },
        },
      ],
    );
    expect(gaps).toEqual([]);
  });

  it.each([
    ["airbnb/airbnb_search", "Look up Airbnb listings in Kalamazoo, MI"],
    ["http-get", "Look up the current exchange rate"],
    ["github/search_repositories", "Search online for reactive-agents repositories"],
    ["github/list_issues", "Look up open issues on github"],
    ["notion/get_page", "Look up the project roadmap in notion"],
    ["postgres/query_records", "Look up customer records in postgres"],
    ["dns/lookup_domain", "Look up DNS records for example.com"],
    ["web/fetch_article", "Find online the latest release notes"],
    ["rag-search", "Look up internal policy guidelines"],
  ])("agent WITH web-search available where %s succeeded has 0 web-search gaps", (toolName, task) => {
    const gaps = detectCompletionGaps(
      task,
      new Set([toolName]),
      [{ name: "web-search" }, { name: toolName }],
      [
        { type: "action", content: `${toolName}({})`, metadata: { toolCall: { name: toolName } } },
        {
          type: "observation",
          content: "ok",
          metadata: { observationResult: { toolName, success: true } },
        },
      ],
    );
    expect(gaps.filter((g) => g.includes("web-search"))).toEqual([]);
  });

  it("agent WITH web-search available and NO search/lookup/fetch tool called STILL flags web-search", () => {
    const gaps = detectCompletionGaps(
      "Look up the weather in Kalamazoo, MI",
      new Set(["file-read"]),
      [{ name: "web-search" }, { name: "file-read" }],
    );
    expect(gaps.length).toBe(1);
    expect(gaps[0]).toContain("web-search");
  });

  it("agent WITH web-search available STILL flags web-search when specialized lookup tool only FAILED in steps", () => {
    const gaps = detectCompletionGaps(
      AIRBNB_TASK,
      new Set(["airbnb/airbnb_search"]),
      [{ name: "web-search" }, { name: "airbnb/airbnb_search" }],
      [
        { type: "action", content: "airbnb/airbnb_search({})", metadata: { toolCall: { name: "airbnb/airbnb_search" } } },
        {
          type: "observation",
          content: "Error: connection refused",
          metadata: { observationResult: { toolName: "airbnb/airbnb_search", success: false } },
        },
      ],
    );
    expect(gaps.filter((g) => g.includes("web-search"))).toHaveLength(1);
  });

  it("agent WITH web-search available has 0 web-search gaps when specialized tool failed first then succeeded", () => {
    const gaps = detectCompletionGaps(
      AIRBNB_TASK,
      new Set(["airbnb/airbnb_search"]),
      [{ name: "web-search" }, { name: "airbnb/airbnb_search" }],
      [
        { type: "action", content: "airbnb/airbnb_search({})", metadata: { toolCall: { name: "airbnb/airbnb_search" } } },
        {
          type: "observation",
          content: "Error: timeout",
          metadata: { observationResult: { toolName: "airbnb/airbnb_search", success: false } },
        },
        { type: "action", content: "airbnb/airbnb_search({})", metadata: { toolCall: { name: "airbnb/airbnb_search" } } },
        {
          type: "observation",
          content: "Found 5 listings",
          metadata: { observationResult: { toolName: "airbnb/airbnb_search", success: true } },
        },
      ],
    );
    expect(gaps.filter((g) => g.includes("web-search"))).toEqual([]);
  });

  it("agent WITH web-search available STILL flags web-search when only a non-lookup MCP tool succeeded", () => {
    const gaps = detectCompletionGaps(
      "Look up news and notify via signal",
      new Set(["signal/send_message"]),
      [{ name: "web-search" }, { name: "signal/send_message" }],
      [
        { type: "action", content: "signal/send_message({})", metadata: { toolCall: { name: "signal/send_message" } } },
        {
          type: "observation",
          content: "sent",
          metadata: { observationResult: { toolName: "signal/send_message", success: true } },
        },
      ],
    );
    expect(gaps.filter((g) => g.includes("web-search"))).toHaveLength(1);
  });
});
