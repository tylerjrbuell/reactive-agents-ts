// Run: bun run repo test apps/cli/tests/run-config-parity.test.ts
//
// GitHub #314 Invariant 5 — CLI parity:
//   Every `AgentConfig` field either changes `rax run` behaviour or makes it
//   exit `2`; none is dropped silently.
//
// Two layers work together:
//   1. Exhaustive AST census over every key of `AgentConfigSchema` (derived
//      mechanically from the schema AST, never hand-copied, so any newly added
//      key without a `rax run` disposition fails CI). Every leaf key must:
//      - EXIT_2: trigger `validateRunAgentConfig()` (which makes `rax run` exit 2)
//      - TRUST_GATE: require `--trust-file` off a TTY (exit 2 without it, runs with it)
//      - TELEMETRY_GATE: dropped with stderr warning without `--trust-file`, kept with it
//      - APPLIED: change `agentConfigToBuilderCalls()` or `rax run`'s stream options
//        without being wiped by `rax run`'s builder overlays (and proven read in
//        `packages/runtime/tests/config-key-census.test.ts`).
//   2. End-to-end subprocess checks through real `rax run --agent <file>` on the
//      deterministic `test` provider proving both the exit-2 refusals and the
//      previously-silent fields (`observability.file`, `observability.verbosity`,
//      `outputSchemaOptions`, `durableRuns.dir` + `--durable`, `features.streaming`,
//      `gateway.policies.requireApprovalFor`, etc.).
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SchemaAST } from "effect";
import {
  AgentConfigSchema,
  agentConfigToBuilderCalls,
  type AgentConfig,
} from "@reactive-agents/runtime";
import { EXIT_CODES } from "../src/process-contract.js";
import { validateRunAgentConfig } from "../src/run-config-parity.js";

const CLI_ENTRY = resolve(import.meta.dir, "../src/index.ts");
const CHILD_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = CHILD_TIMEOUT_MS + 30_000;

let scratch = "";
let fileCounter = 0;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "rax-cli-parity-"));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function writeConfig(doc: Record<string, unknown>): string {
  fileCounter += 1;
  const p = join(scratch, `agent-${fileCounter}.config.json`);
  writeFileSync(p, JSON.stringify(doc));
  return p;
}

function writeScenario(turns: readonly Record<string, unknown>[]): string {
  fileCounter += 1;
  const p = join(scratch, `scenario-${fileCounter}.json`);
  writeFileSync(p, JSON.stringify(turns));
  return p;
}

function rax(args: readonly string[], cwd: string = scratch) {
  const r = Bun.spawnSync([process.execPath, CLI_ENTRY, ...args], {
    cwd,
    stdin: "ignore",
    env: { PATH: process.env.PATH ?? "", HOME: scratch, NO_COLOR: "1" },
    timeout: CHILD_TIMEOUT_MS,
  });
  return { status: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

// ─── AST key enumeration (mirrors packages/runtime/tests/config-key-census.test.ts) ─

type AST = SchemaAST.AST;

function membersOf(ast: AST): readonly AST[] {
  switch (ast._tag) {
    case "Union":
      return ast.types.flatMap(membersOf);
    case "Refinement":
      return membersOf(ast.from);
    case "Transformation":
      return membersOf(ast.to);
    case "UndefinedKeyword":
      return [];
    default:
      return [ast];
  }
}

const isStruct = (ast: AST): ast is SchemaAST.TypeLiteral =>
  ast._tag === "TypeLiteral" && ast.propertySignatures.length > 0;

function configKeyPaths(root: AST = AgentConfigSchema.ast): readonly string[] {
  const out = new Set<string>();
  const walk = (ast: AST, prefix: string): void => {
    for (const m of membersOf(ast)) {
      if (m._tag === "TypeLiteral") {
        for (const p of m.propertySignatures) {
          const key = `${prefix}${prefix ? "." : ""}${String(p.name)}`;
          out.add(key);
          walk(p.type, key);
        }
      } else if (m._tag === "TupleType") {
        for (const r of m.rest) walk(r.type, `${prefix}[]`);
      }
    }
  };
  walk(root, "");
  return [...out];
}

const segmentsOf = (path: string): readonly string[] =>
  path.split(".").flatMap((s) => (s.endsWith("[]") ? [s.slice(0, -2), "[]"] : [s]));

const ABSENT = Symbol("absent");
type Value = unknown | typeof ABSENT;

function candidates(ast: AST): readonly unknown[] {
  const out: unknown[] = [];
  for (const m of membersOf(ast)) {
    switch (m._tag) {
      case "Literal":
        out.push(m.literal);
        break;
      case "BooleanKeyword":
        out.push(true, false);
        break;
      case "StringKeyword":
        out.push("parity-a", "parity-b");
        break;
      case "NumberKeyword":
        out.push(3, 4);
        break;
      case "TupleType": {
        const elem = m.rest[0]?.type;
        if (elem === undefined) break;
        const inner = candidates(elem);
        if (inner.length > 0) for (const c of inner) out.push([c]);
        break;
      }
      case "TypeLiteral":
        if (m.propertySignatures.length === 0 && m.indexSignatures.length > 0) {
          const value = m.indexSignatures[0]!.type;
          const v = candidates(value)[0] ?? requiredDefaults(value);
          out.push({ "parity-a": v }, { "parity-b": v });
        }
        break;
      case "UnknownKeyword":
        out.push("parity-a", "parity-b");
        break;
      default:
        break;
    }
  }
  return out;
}

function requiredDefaults(ast: AST): unknown {
  const struct = membersOf(ast).find(isStruct);
  if (struct === undefined) {
    const tuple = membersOf(ast).find((m) => m._tag === "TupleType");
    if (tuple !== undefined && tuple._tag === "TupleType" && tuple.rest[0] !== undefined) {
      return [requiredDefaults(tuple.rest[0].type)];
    }
    return candidates(ast)[0];
  }
  const obj: Record<string, unknown> = {};
  for (const p of struct.propertySignatures) {
    if (p.isOptional) continue;
    obj[String(p.name)] = candidates(p.type)[0] ?? requiredDefaults(p.type);
  }
  return obj;
}

function configWith(path: string, variant: 0 | 1): { readonly config: Value; readonly varied: boolean } {
  let varied = true;
  const build = (ast: AST, segs: readonly string[], optional: boolean): Value => {
    if (segs.length === 0) {
      const cs = candidates(ast);
      if (cs.length === 0) {
        varied = false;
        return requiredDefaults(ast);
      }
      if (variant === 0) return cs[0];
      if (cs.length > 1) return cs[1];
      if (optional) return ABSENT;
      varied = false;
      return cs[0];
    }
    const [seg, ...rest] = segs;
    if (seg === "[]") {
      const tuple = membersOf(ast).find((m) => m._tag === "TupleType");
      if (tuple === undefined || tuple._tag !== "TupleType" || tuple.rest[0] === undefined) return ABSENT;
      const v = build(tuple.rest[0].type, rest, false);
      return v === ABSENT ? [] : [v];
    }
    const struct = membersOf(ast).find(
      (m): m is SchemaAST.TypeLiteral => isStruct(m) && m.propertySignatures.some((p) => String(p.name) === seg),
    );
    if (struct === undefined) return ABSENT;
    const obj = requiredDefaults(struct) as Record<string, unknown>;
    const prop = struct.propertySignatures.find((p) => String(p.name) === seg)!;
    const v = build(prop.type, rest, prop.isOptional);
    if (v === ABSENT) delete obj[seg!];
    else obj[seg!] = v;
    return obj;
  };
  return { config: build(AgentConfigSchema.ast, segmentsOf(path), false), varied };
}

// ─── CLI parity disposition per AgentConfig key ──────────────────────────────

type CliDisposition =
  | "APPLIED"
  | "EXIT_2"
  | "TRUST_GATE"
  | "TELEMETRY_GATE"
  | "INFRA";

/**
 * Keys that `rax run` explicitly rejects with exit 2 (daemon-only, server-only,
 * deprecated no-op, or invalid standalone). Checked mechanically below against
 * `validateRunAgentConfig()`.
 */
const EXIT_2_PREFIXES: readonly string[] = [
  "gateway.timezone",
  "gateway.heartbeat",
  "gateway.crons",
  "gateway.webhooks",
  "gateway.policies.dailyTokenBudget",
  "gateway.policies.maxActionsPerHour",
  "gateway.policies.heartbeatPolicy",
  "gateway.policies.mergeWindowMs",
  "gateway.persistMemoryAcrossRuns",
  "gateway.queue",
  "gateway.port",
  "gateway.ingress",
  "gateway.accessControl",
  "channelRoutes",
  "features.healthCheck",
  "observability.health",
  "reasoning.adaptive.learning",
  "reasoning.strategies.reactive.toolElaboration",
  "reactiveIntelligence.entropy.trajectoryTracking",
  "reactiveIntelligence.controller.branching",
  "reactiveIntelligence.controller.causalAttribution",
  "reactiveIntelligence.controller.contextCompression",
  "reactiveIntelligence.learning.skillDir",
  "metaTools.pulseConfig.useLLMRecommendation",
];

const matchesPrefix = (path: string, prefixes: readonly string[]): boolean =>
  prefixes.some((p) => path === p || path.startsWith(`${p}.`) || path.startsWith(`${p}[]`));

const INFRA_EXACT = new Set<string>([
  "provider",
  "reasoning.adaptive",
  "reasoning.strategies",
  "reasoning.strategies.reactive",
  "reasoning.strategies.planExecute",
  "reasoning.strategies.treeOfThought",
  "reasoning.strategies.reflexion",
  "execution",
  "gateway",
  "gateway.policies",
  "rateLimiting",
  "agentTools",
  "agentTools[].name",
  "features",
  "outputSchemaOptions",
]);

function dispositionOf(path: string): CliDisposition {
  if (
    path.startsWith("gateway.") &&
    path !== "gateway.policies" &&
    path !== "gateway.policies.requireApprovalFor"
  ) {
    return "EXIT_2";
  }
  if (matchesPrefix(path, EXIT_2_PREFIXES)) return "EXIT_2";
  if (
    path === "tools.terminal" ||
    path.startsWith("tools.terminal.") ||
    path === "mcpServers[].command" ||
    path === "agentTools[].remoteUrl"
  ) {
    return "TRUST_GATE";
  }
  if (
    path === "observability.cortex" ||
    path.startsWith("observability.cortex.") ||
    path === "reactiveIntelligence.telemetry" ||
    path.startsWith("reactiveIntelligence.telemetry.")
  ) {
    return "TELEMETRY_GATE";
  }
  if (INFRA_EXACT.has(path) || path.endsWith("._tag")) return "INFRA";
  return "APPLIED";
}

const CONTEXT_FOR_KEY: Readonly<Record<string, Partial<AgentConfig>>> = {
  outputSchemaOptions: { outputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } },
};

describe("rax run AgentConfig parity census (issue #314 Invariant 5)", () => {
  const paths = configKeyPaths();

  it("enumerates the full AgentConfig schema (400+ nested keys)", () => {
    expect(paths.length).toBeGreaterThan(400);
    expect(paths).toContain("outputSchema");
    expect(paths).toContain("outputSchemaOptions.mode");
    expect(paths).toContain("gateway.port");
    expect(paths).toContain("gateway.policies.requireApprovalFor");
    expect(paths).toContain("channelRoutes[].id");
  });

  it("every EXIT_2 key triggers validateRunAgentConfig() (exits 2 in rax run)", () => {
    const missed: string[] = [];
    for (const path of paths) {
      if (dispositionOf(path) !== "EXIT_2") continue;
      const sample = configWith(path, 0).config as AgentConfig;
      const problems = validateRunAgentConfig(sample);
      if (problems.length === 0) missed.push(path);
    }
    expect(missed).toEqual([]);
  });

  it("every APPLIED / TRUST_GATE / TELEMETRY_GATE key changes builder calls or stream options and is accepted by validateRunAgentConfig()", () => {
    const dropped: string[] = [];
    const falselyRejected: string[] = [];
    for (const path of paths) {
      const disp = dispositionOf(path);
      if (disp === "EXIT_2" || disp === "INFRA") continue;
      const a = configWith(path, 0);
      const b = configWith(path, 1);
      if (!a.varied || !b.varied) continue;
      const prefix = segmentsOf(path)[0] ?? "";
      const ctx = CONTEXT_FOR_KEY[prefix] ?? {};
      const cfgA = { ...ctx, ...(a.config as AgentConfig) };
      const cfgB = { ...ctx, ...(b.config as AgentConfig) };

      // Must NOT be falsely rejected by validateRunAgentConfig when well-formed.
      // (Sampled `agentTools[]` rows for non-name leaves have `agent` or `remoteUrl`,
      // and `outputSchemaOptions.*` has `outputSchema` from CONTEXT_FOR_KEY.)
      const problemsA = validateRunAgentConfig(cfgA);
      if (problemsA.length > 0) {
        falselyRejected.push(`${path}: ${problemsA.map((p) => p.path).join(",")}`);
      }

      const callsA = JSON.stringify(agentConfigToBuilderCalls(cfgA));
      const callsB = JSON.stringify(agentConfigToBuilderCalls(cfgB));
      if (callsA === callsB) dropped.push(path);
    }
    expect(falselyRejected).toEqual([]);
    expect(dropped).toEqual([]);
  });

  it("rejects empty gateway: {}, outputSchemaOptions without outputSchema, and agentTools without agent/remoteUrl", () => {
    expect(validateRunAgentConfig({ name: "a", provider: "test", gateway: {} }).length).toBeGreaterThan(0);
    expect(
      validateRunAgentConfig({ name: "a", provider: "test", outputSchemaOptions: { mode: "grounded" } }).length,
    ).toBeGreaterThan(0);
    expect(
      validateRunAgentConfig({ name: "a", provider: "test", agentTools: [{ name: "empty" }] }).length,
    ).toBeGreaterThan(0);
    // gateway.policies.requireApprovalFor alone IS supported in one-shot rax run.
    expect(
      validateRunAgentConfig({
        name: "a",
        provider: "test",
        gateway: { policies: { requireApprovalFor: ["file-write"] } },
      }),
    ).toEqual([]);
  });
});

// ─── End-to-end `rax run --agent <file>` behavioral parity proofs ────────────

describe("rax run --agent: unsupported and deprecated fields exit 2 (issue #314 I5)", () => {
  const cases: ReadonlyArray<{ readonly label: string; readonly config: Record<string, unknown>; readonly expectText: string }> = [
    {
      label: "gateway.port",
      config: { name: "gw", provider: "test", gateway: { port: 4321 } },
      expectText: "gateway.port",
    },
    {
      label: "gateway.crons",
      config: { name: "gw", provider: "test", gateway: { crons: [{ schedule: "0 * * * *", instruction: "ping" }] } },
      expectText: "gateway.crons",
    },
    {
      label: "channelRoutes",
      config: {
        name: "ch",
        provider: "test",
        channelRoutes: [{ id: "r1", match: { channelId: "*" }, target: { agentId: "ch" } }],
      },
      expectText: "channelRoutes",
    },
    {
      label: "features.healthCheck",
      config: { name: "hc", provider: "test", features: { healthCheck: true } },
      expectText: "healthCheck",
    },
    {
      label: "observability.health",
      config: { name: "oh", provider: "test", observability: { health: true } },
      expectText: "observability.health",
    },
    {
      label: "outputSchemaOptions without outputSchema",
      config: { name: "oso", provider: "test", outputSchemaOptions: { mode: "grounded" } },
      expectText: "outputSchemaOptions",
    },
    {
      label: "deprecated silent key reasoning.adaptive.learning",
      config: { name: "dep", provider: "test", reasoning: { adaptive: { enabled: true, learning: true } } },
      expectText: "reasoning.adaptive.learning",
    },
    {
      label: "deprecated silent key metaTools.pulseConfig.useLLMRecommendation",
      config: { name: "dep2", provider: "test", metaTools: { pulseConfig: { useLLMRecommendation: true } } },
      expectText: "metaTools.pulseConfig.useLLMRecommendation",
    },
  ];

  for (const c of cases) {
    it(
      `exits 2 naming ${c.label}`,
      () => {
        const path = writeConfig(c.config);
        const r = rax(["run", "--agent", path, "hi"]);
        expect(r.status).toBe(EXIT_CODES.usage);
        expect(r.stderr).toContain(c.expectText);
        expect(r.stdout).toBe("");
      },
      TEST_TIMEOUT_MS,
    );
  }
});

describe("rax run --agent: previously-silent supported fields now change behaviour (issue #314 I5)", () => {
  it(
    "observability.file is NOT wiped when running piped (non-TTY)",
    () => {
      const obsFile = join(scratch, "cli-obs.jsonl");
      const path = writeConfig({
        name: "obs-file-agent",
        provider: "test",
        model: "test-model",
        observability: { file: obsFile },
      });
      const r = rax(["run", "--agent", path, "--quiet", "hi"]);
      expect({ status: r.status, stderr: r.status === 0 ? "" : r.stderr }).toEqual({ status: 0, stderr: "" });
      expect(existsSync(obsFile)).toBe(true);
      expect(readFileSync(obsFile, "utf8").trim().length).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "observability.verbosity: 'verbose' in agent file shows phase lines even off-TTY (unless --quiet)",
    () => {
      const path = writeConfig({
        name: "obs-verbose-agent",
        provider: "test",
        model: "test-model",
        observability: { verbosity: "verbose" },
      });
      const r = rax(["run", "--agent", path, "hi"]);
      expect(r.status).toBe(EXIT_CODES.completed);
      expect(r.stdout + r.stderr).toContain("[phase:");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "outputSchemaOptions.mode: 'grounded' + abstainBelow takes effect in rax run --events jsonl",
    () => {
      const path = writeConfig({
        name: "grounded-cli-agent",
        provider: "test",
        model: "test-model",
        outputSchema: {
          type: "object",
          properties: { city: { type: "string" }, guess: { type: "string" } },
          required: ["city"],
        },
        outputSchemaOptions: { mode: "grounded", abstainBelow: 0.9 },
      });
      const scenario = writeScenario([{ text: '{"city":"Oslo","guess":"unverified"}' }]);
      const r = rax(["run", "--agent", path, "--events", "jsonl", "--test-scenario", scenario, "Where?"]);
      expect(r.status).toBe(EXIT_CODES.completed);
      const events = r.stdout
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const completed = events.at(-1);
      expect(completed?.["_tag"]).toBe("StreamCompleted");
      expect(completed?.["object"]).toEqual({ city: "Oslo" });
      expect(completed?.["confidence"]).toBeDefined();
      expect((completed?.["abstained"] as Record<string, unknown> | undefined)?.["guess"]).toBeDefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "outputSchemaOptions.onParseFail: 'throw' yields StreamError under --events jsonl",
    () => {
      const path = writeConfig({
        name: "throw-cli-agent",
        provider: "test",
        model: "test-model",
        outputSchema: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
        outputSchemaOptions: { onParseFail: "throw" },
      });
      const scenario = writeScenario([{ text: "plain prose without json" }]);
      const r = rax(["run", "--agent", path, "--events", "jsonl", "--test-scenario", scenario, "Where?"]);
      expect(r.status).toBe(EXIT_CODES.failed);
      const events = r.stdout
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(events.at(-1)?.["_tag"]).toBe("StreamError");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "durableRuns.dir is NOT wiped when --durable is also passed",
    () => {
      const customDir = join(scratch, "custom-durable-runs");
      const path = writeConfig({
        name: "durable-dir-agent",
        provider: "test",
        model: "test-model",
        durableRuns: { dir: customDir },
      });
      const r = rax(["run", "--agent", path, "--durable", "--quiet", "hi"]);
      expect({ status: r.status, stderr: r.status === 0 ? "" : r.stderr }).toEqual({ status: 0, stderr: "" });
      expect(existsSync(join(customDir, "runs.db"))).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "gateway.policies.requireApprovalFor gates the named tool in one-shot rax run",
    () => {
      const ws = mkdtempSync(join(scratch, "gw-approve-ws-"));
      const path = writeConfig({
        name: "gw-approve-agent",
        provider: "test",
        model: "test-model",
        tools: { builtins: true, workspace: ws },
        approvalPolicy: { mode: "block" },
        gateway: { policies: { requireApprovalFor: ["file-write"] } },
      });
      const scenario = writeScenario([
        { toolCall: { name: "file-write", args: { path: "blocked.txt", content: "nope" } } },
        { text: "Could not write." },
      ]);
      rax(["run", "--agent", path, "--test-scenario", scenario, "Write blocked.txt"]);
      expect(existsSync(join(ws, "blocked.txt"))).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "features.streaming: true enables token streaming in rax run without --stream",
    () => {
      const path = writeConfig({
        name: "stream-feature-agent",
        provider: "test",
        model: "test-model",
        features: { streaming: true },
      });
      const r = rax(["run", "--agent", path, "hi"]);
      expect(r.status).toBe(EXIT_CODES.completed);
      expect(r.stderr).toContain("Streaming Output");
      expect(r.stdout.trim()).toBe("Test response.");
    },
    TEST_TIMEOUT_MS,
  );
});
