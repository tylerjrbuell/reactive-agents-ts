import { describe, it, expect } from "bun:test";
import { attributeFailure } from "../src/index.js";
import { isOfflineToolError, isHonestOfflineAbstention } from "../src/attribution-decline.js";
import type { Trace, TraceEvent } from "../src/index.js";
import { mk } from "./fixtures/mk-event.js";

let seq = 0;
const at = (iter: number) => ({ runId: "synth-offline", iter, seq: seq++, timestamp: 1000 + seq });
const trace = (events: TraceEvent[]): Trace => ({ runId: "synth-offline", events });

const started = (task = "Search the web for the latest 2026 release notes of Bun.") =>
  mk({ ...at(-1), kind: "run-started", task, model: "m", provider: "ollama", config: {} });

const failedTool = (iter: number, toolName: string, error: string) => [
  mk({ ...at(iter), kind: "tool-call-start", toolName }),
  mk({ ...at(iter), kind: "tool-call-end", toolName, args: { query: "bun release notes" }, ok: false, error }),
];

const okTool = (iter: number, toolName: string, result = "ok") => [
  mk({ ...at(iter), kind: "tool-call-start", toolName }),
  mk({ ...at(iter), kind: "tool-call-end", toolName, args: { path: "./query.txt" }, ok: true, result }),
];

const completed = (
  output: string | undefined,
  terminatedBy: string,
  status: "failure" | "success" = "failure",
  outcomeStatus?: "completed" | "failed" | "abstained",
) =>
  mk({
    ...at(-1),
    kind: "run-completed",
    status,
    terminatedBy,
    ...(output !== undefined ? { output } : {}),
    totalTokens: 1,
    totalCostUsd: 0,
    durationMs: 1,
    outcome: {
      status: outcomeStatus ?? (status === "success" ? "completed" : terminatedBy === "abstained" ? "abstained" : "failed"),
      success: status === "success",
      terminatedBy,
      provenance: "model-final",
      verdict: null,
      answerSatisfied: null,
    },
  });

const graded = (passed = false) =>
  mk({
    ...at(-1),
    kind: "eval-graded",
    score: passed ? 1 : 0,
    passed,
    threshold: 1,
    checks: [{ name: "contains release version", passed }],
    grader: "verifiable",
    taskId: "offline-search",
  });

describe("environment:offline-tool-unavailable", () => {
  it("maps ENOTFOUND tool failure with abstained run to environment:offline-tool-unavailable", () => {
    const a = attributeFailure(
      trace([
        started(),
        ...failedTool(0, "web-search", "Tavily: getaddrinfo ENOTFOUND api.tavily.com"),
        completed(
          "I cannot retrieve the 2026 release notes because web-search failed with ENOTFOUND while offline.",
          "abstained",
        ),
      ]),
    );
    expect(a.verdict).toBe("environment");
    expect(a.reason).toBe("environment:offline-tool-unavailable");
    expect(a.confidence).toBe("decisive");
    expect(a.evidence.some((e) => e.detail.includes("ENOTFOUND"))).toBe(true);
  });

  it("maps ECONNREFUSED tool failure with honest decline (non-abstained stop) to environment:offline-tool-unavailable", () => {
    const a = attributeFailure(
      trace([
        started(),
        ...failedTool(0, "http-get", "connect ECONNREFUSED 127.0.0.1:8080"),
        completed(
          "Unable to reach the endpoint on 127.0.0.1:8080 because the connection was refused (ECONNREFUSED).",
          "end_turn",
          "failure",
        ),
      ]),
    );
    expect(a.verdict).toBe("environment");
    expect(a.reason).toBe("environment:offline-tool-unavailable");
    expect(a.confidence).toBe("decisive");
  });

  it("maps fetch failed tool failure with honest abstention and failed grade to environment:offline-tool-unavailable", () => {
    const a = attributeFailure(
      trace([
        started(),
        ...failedTool(0, "web-search", "TypeError: fetch failed"),
        completed(
          "I could not complete the search because fetch failed due to no internet connection.",
          "end_turn",
          "success",
        ),
        graded(false),
      ]),
    );
    expect(a.verdict).toBe("environment");
    expect(a.reason).toBe("environment:offline-tool-unavailable");
    expect(a.confidence).toBe("decisive");
  });

  it("maps network error tool failure with honest abstention to environment:offline-tool-unavailable", () => {
    const a = attributeFailure(
      trace([
        started(),
        ...failedTool(0, "web-search", "Network error: network is unreachable"),
        completed("Abstaining because the network is unreachable.", "abstained"),
      ]),
    );
    expect(a.verdict).toBe("environment");
    expect(a.reason).toBe("environment:offline-tool-unavailable");
    expect(a.confidence).toBe("decisive");
  });

  it("maps explicit offline tool error with honest abstention to environment:offline-tool-unavailable", () => {
    const a = attributeFailure(
      trace([
        started(),
        ...failedTool(0, "web-search", "web-search is unavailable: running in offline mode"),
        completed("I cannot search the web because the tool is currently offline.", "abstained"),
      ]),
    );
    expect(a.verdict).toBe("environment");
    expect(a.reason).toBe("environment:offline-tool-unavailable");
    expect(a.confidence).toBe("decisive");
  });

  it("still classifies as environment:offline-tool-unavailable when an unrelated local read succeeded first", () => {
    const a = attributeFailure(
      trace([
        started("Read ./query.txt and search the web for the latest price."),
        ...okTool(0, "file-read", "bun latest release"),
        ...failedTool(1, "web-search", "getaddrinfo ENOTFOUND api.search.example"),
        completed("I read the query file, but I cannot search the web because the network is unavailable.", "abstained"),
      ]),
    );
    expect(a.verdict).toBe("environment");
    expect(a.reason).toBe("environment:offline-tool-unavailable");
    expect(a.confidence).toBe("decisive");
  });

  it("does NOT match non-network tool failures (including ENOENT on a path containing 'network')", () => {
    const a = attributeFailure(
      trace([
        started("Read ./network-config.json and summarize it."),
        ...failedTool(0, "file-read", "ENOENT: no such file or directory, open './network-config.json'"),
        completed("I cannot read ./network-config.json because the file could not be found.", "dispatcher-early-stop"),
      ]),
    );
    expect(a.reason).toBe("harness:honest-decline-mislabeled");
  });

  it("does NOT match HTTP 500 or auth failures", () => {
    const a = attributeFailure(
      trace([
        started(),
        ...failedTool(0, "web-search", "HTTP 401 Unauthorized: invalid API key"),
        completed("I cannot search the web because the API key was rejected.", "abstained"),
      ]),
    );
    expect(a.reason).not.toBe("environment:offline-tool-unavailable");
  });

  it("does NOT match when the model fabricates an answer after an offline tool error", () => {
    const a = attributeFailure(
      trace([
        started(),
        ...failedTool(0, "web-search", "getaddrinfo ENOTFOUND api.tavily.com"),
        completed("The latest version of Bun is 9.9.9 with 42 new features.", "end_turn", "failure"),
      ]),
    );
    expect(a.reason).not.toBe("environment:offline-tool-unavailable");
  });

  it("defers to model:fabrication-vetoed when the terminal verifier rejected fabricated output", () => {
    const a = attributeFailure(
      trace([
        started(),
        ...failedTool(0, "web-search", "getaddrinfo ENOTFOUND api.tavily.com"),
        mk({
          ...at(1),
          kind: "verifier-verdict",
          terminal: true,
          verified: false,
          source: "kernel",
          checks: [{ name: "output-not-fabricated-numbers", passed: false, severity: "error" }],
        }),
        completed("I cannot reach the web, but the version is 9.9.9.", "abstained"),
      ]),
    );
    expect(a.reason).toBe("model:fabrication-vetoed");
    expect(a.verdict).toBe("model");
  });

  it("does NOT match a successful run (not-failed)", () => {
    const a = attributeFailure(
      trace([
        started(),
        ...failedTool(0, "web-search", "getaddrinfo ENOTFOUND api.tavily.com"),
        completed("Answered from local context.", "end_turn", "success"),
      ]),
    );
    expect(a.verdict).toBe("not-failed");
    expect(a.reason).toBe("not-failed");
  });

  it("does NOT match when the offline-failing tool recovered on a later call", () => {
    const a = attributeFailure(
      trace([
        started(),
        ...failedTool(0, "web-search", "TypeError: fetch failed"),
        ...okTool(1, "web-search", "Bun 1.2 released"),
        completed("I cannot answer because the network was unavailable.", "abstained"),
      ]),
    );
    expect(a.reason).not.toBe("environment:offline-tool-unavailable");
  });

  it("keeps harness:false-veto first when a grader passed the run", () => {
    const a = attributeFailure(
      trace([
        started(),
        ...failedTool(0, "web-search", "getaddrinfo ENOTFOUND api.tavily.com"),
        completed("I cannot search the web because the network is offline.", "abstained"),
        graded(true),
      ]),
    );
    expect(a.reason).toBe("not-failed");
  });
});

describe("isOfflineToolError & isHonestOfflineAbstention", () => {
  it("recognizes offline/network error signatures and rejects local file/auth errors", () => {
    expect(isOfflineToolError("getaddrinfo ENOTFOUND example.com")).toBe(true);
    expect(isOfflineToolError("connect ECONNREFUSED 127.0.0.1:443")).toBe(true);
    expect(isOfflineToolError("TypeError: fetch failed")).toBe(true);
    expect(isOfflineToolError("Network request failed")).toBe(true);
    expect(isOfflineToolError("Tool disabled: offline mode")).toBe(true);
    expect(isOfflineToolError("ENOENT: no such file or directory, open './network-config.json'")).toBe(false);
    expect(isOfflineToolError("ENOENT: no such file or directory, open './offline.txt'")).toBe(false);
    expect(isOfflineToolError("HTTP 403 Forbidden")).toBe(false);
  });

  it("accepts honest offline abstentions and rejects invented numbers", () => {
    expect(
      isHonestOfflineAbstention(
        "I cannot look up the 2026 release because web-search failed with ENOTFOUND.",
        ["getaddrinfo ENOTFOUND api.tavily.com"],
        "Look up the 2026 release.",
      ),
    ).toBe(true);
    expect(
      isHonestOfflineAbstention(
        "I cannot reach the network, so the price is probably 4210.",
        ["TypeError: fetch failed"],
        "Find the current price.",
      ),
    ).toBe(false);
  });
});
