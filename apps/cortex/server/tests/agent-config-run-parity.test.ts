/**
 * Run-option parity guard: the desk, Lab and chat share one config (`AgentConfig`), one POST body
 * (`cortexRunsPostBody`) and one prefill (`prefillFromSnapshot`).
 *
 * QA round 5 found `toolPosture` was missing from the body (a desk or Lab run could not carry it) and
 * that "Edit and rerun" dropped about twenty fields, because the body and the prefill were two
 * hand-kept field lists that drifted from `AgentConfig`.
 *
 * Add a key to `AgentConfig` and this test fails until the key gets a decision in {@link RUN_OPTIONS}
 * (it travels in a run body, populated below) or {@link NOT_RUN_OPTIONS} (with the reason). The round
 * trip then proves the decision holds across the REAL boundary: UI body, the server's body schema
 * and `runBodyToLaunchParams`, then the Lab prefill back to the same body.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Value } from "@sinclair/typebox/value";
import { RunConfigBody, runBodyToLaunchParams } from "../api/runs.js";
import { cortexRunsPostBody } from "../../ui/src/lib/cortex-runs-post-body.js";
import { hydrateAgentConfig } from "../../ui/src/lib/types/agent-config.js";
import { builderDefaults, prefillFromSnapshot } from "../../ui/src/lib/lab-builder.js";
import { FULL_CONFIG_BODY } from "./fixtures/full-config-body.js";

/** Keys of `interface AgentConfig`, read from its source (the interface has no runtime form). */
function agentConfigKeys(): string[] {
  const src = readFileSync(new URL("../../ui/src/lib/types/agent-config.ts", import.meta.url), "utf8");
  const body = /export interface AgentConfig \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? "";
  return [...body.matchAll(/^ {2}(?:readonly )?(\w+)\??:/gm)].map((m) => m[1]!);
}

/** AgentConfig keys that are not run options, each with the reason. */
const NOT_RUN_OPTIONS: Readonly<Record<string, string>> = {
  prompt: "the run's task is its own argument of cortexRunsPostBody, not a config field",
  channels: "saved gateway agents only (channel adapters)",
  gateway: "saved gateway agents only (schedules, triggers)",
  lifecycleWebhooks: "saved agents only (fired by the gateway process)",
};

/** Keys that travel in a run body: they must be set (non-default) in {@link POPULATED}. */
const POPULATED: Readonly<Record<string, unknown>> = {
  ...FULL_CONFIG_BODY,
  thinking: true,
  numCtx: 8192,
  toolPosture: "read-only",
  mcpServerIds: ["mcp-one"],
  contextSynthesis: "llm",
  memory: { working: false, episodic: true, semantic: true },
  persona: { enabled: true, name: "Ada", role: "analyst", background: "", instructions: "Be exact.", tone: "formal", traits: ["curious"], responseStyle: "bullets" },
  strategySwitching: true,
  observabilityVerbosity: "verbose",
  terminalShellAllowedCommands: "ls, cat",
  outputSchema: { type: "object", properties: { answer: { type: "string" } } },
  outputSchemaOnParseFail: "throw",
  harness: { toolFilter: "strict" },
  documents: [{ source: "notes.md", content: "hello", format: "markdown" }],
  budget: { tokenLimit: 5000, costLimit: 0.5 },
  grounding: { mode: "warn" },
  askBeforeRiskyTools: false,
  variables: [{ name: "topic", type: "string", required: true }],
};

/** Run-option keys; each must be populated above and survive body, server and prefill. */
const RUN_OPTIONS = agentConfigKeys().filter((k) => !(k in NOT_RUN_OPTIONS));

describe("AgentConfig run-option parity", () => {
  it("has a decision for every AgentConfig key (a new key fails here until classified)", () => {
    const keys = agentConfigKeys();
    expect(keys.length).toBeGreaterThan(40); // the interface was actually read
    const unclassified = RUN_OPTIONS.filter((k) => !(k in POPULATED));
    expect(unclassified).toEqual([]);
    for (const k of Object.keys(NOT_RUN_OPTIONS)) expect(keys).toContain(k); // no stale entries
  });

  const cfg = hydrateAgentConfig({ ...POPULATED, workspace: tmpdir() });
  const body = cortexRunsPostBody("do the thing", cfg);

  it("the run body carries every run option the config holds", () => {
    const missing = RUN_OPTIONS.filter((k) => !(k in body) && k !== "askBeforeRiskyTools");
    expect(missing).toEqual([]);
    expect(body.askBeforeRiskyTools).toBe(false); // only the opt-out is sent
    expect(body.toolPosture).toBe("read-only");
  });

  it("the server accepts that body and keeps the run options in the launch snapshot", () => {
    expect([...Value.Errors(RunConfigBody, body)].map((e) => `${e.path} ${e.message}`)).toEqual([]);
    const launch = runBodyToLaunchParams(body as Parameters<typeof runBodyToLaunchParams>[0], tmpdir());
    expect(launch.toolPosture).toBe("read-only");
    const dropped = RUN_OPTIONS.filter((k) => !["askBeforeRiskyTools", "durableRuns", "approvalPolicy"].includes(k) && !(k in launch));
    expect(dropped).toEqual([]);
  });

  it("Edit and rerun restores every run option: body, server snapshot and prefill round-trip to the same body", () => {
    const launch = runBodyToLaunchParams(body as Parameters<typeof runBodyToLaunchParams>[0], tmpdir());
    // Start the builder from other defaults, so only the snapshot can supply the values.
    const prefilled = prefillFromSnapshot(builderDefaults({ defaultProvider: "ollama", defaultModel: "other" }), JSON.parse(JSON.stringify(launch)));
    expect(cortexRunsPostBody("do the thing", prefilled)).toEqual(body);
  });
});
