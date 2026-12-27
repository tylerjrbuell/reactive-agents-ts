// Run: bun run repo test packages/reasoning/tests/kernel/act/allowlist-cold-mcp-and-approved-repetition.test.ts
import { describe, it, expect } from "bun:test";
import { Effect, Layer, Option } from "effect";
import { EventBusLive } from "@reactive-agents/core";
import { TestLLMServiceLayer } from "@reactive-agents/llm-provider";
import { TextParseDriver, ToolService, ToolServiceLive } from "@reactive-agents/tools";
import type { Context } from "effect";

type LiveTools = Context.Tag.Service<typeof ToolService>;
const toKernelTools = (ts: LiveTools): ToolServiceInstance & { readonly listLazyMCPServers?: () => Effect.Effect<readonly string[], never> } => ({
  execute: (req) => ts.execute({ toolName: req.toolName, arguments: req.arguments, agentId: req.agentId, sessionId: req.sessionId }),
  getTool: (name) => ts.getTool(name),
  listTools: (filter) => ts.listTools(filter),
  ...(ts.listLazyMCPServers ? { listLazyMCPServers: () => ts.listLazyMCPServers!() } : {}),
});
import { handleActing } from "../../../src/kernel/capabilities/act/act.js";
import { evaluateToolPolicy } from "../../../src/kernel/capabilities/act/tool-observe.js";
import { repetitionGuard } from "../../../src/kernel/capabilities/act/guard.js";
import { reconEligibleSchemas } from "../../../src/kernel/policy/plan-recon.js";
import { runApprovalResumeReentry } from "../../../src/kernel/loop/runner-resume-reentry.js";
import {
  initialKernelState,
  noopHooks,
  type KernelContext,
  type KernelState,
  type ToolServiceInstance,
} from "../../../src/kernel/state/kernel-state.js";
import { CONTEXT_PROFILES } from "../../../src/context/context-profile.js";
import { RunEnvelope, buildRunEnvelope } from "../../../src/kernel/envelope/run-envelope.js";
import type { StepId } from "../../../src/types/step.js";

describe("Issue #621 — empty allowedTools fails closed in kernel", () => {
  it("evaluateToolPolicy blocks non-meta tools when allowedTools is an empty array", () => {
    const blocked = evaluateToolPolicy("file-read", { allowedTools: [] });
    expect(blocked.blocked).toBe(true);

    const unrestricted = evaluateToolPolicy("file-read", {});
    expect(unrestricted.blocked).toBe(false);

    const meta = evaluateToolPolicy("final-answer", { allowedTools: [] });
    expect(meta.blocked).toBe(false);
  }, 15000);

  it("reconEligibleSchemas returns no tools when allowedTools is an empty array", () => {
    const schemas = reconEligibleSchemas({
      posture: "plan",
      harness: { planRecon: true } as never,
      allowedTools: [],
      allToolSchemas: [
        { name: "file-read", description: "read", parameters: [], effect: "read" },
      ],
    });
    expect(schemas).toEqual([]);
  }, 15000);
});

describe("Issue #621 — one-hop cold <server>/<tool> bypasses availableToolGuard for registered lazy servers", () => {
  it("reaches ToolService cold auto-hydration without prior load_mcp_server", async () => {
    let initializeCount = 0;
    let callCount = 0;
    const server = Bun.serve({
      port: 0,
      idleTimeout: 5,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method: string };
        if (body.method === "initialize") {
          initializeCount += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "lazy", version: "1.0.0" },
            },
          });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }],
            },
          });
        }
        if (body.method === "tools/call") {
          callCount += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "echoed-one-hop" }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });

    try {
      const layer = Layer.mergeAll(
        ToolServiceLive.pipe(Layer.provide(EventBusLive)),
        TestLLMServiceLayer(),
      );
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const ts = yield* ToolService;
          yield* ts.registerLazyMCPServer!({
            name: "lazy",
            transport: "streamable-http",
            endpoint: `http://localhost:${server.port}/mcp`,
          });

          const state: KernelState = {
            ...initialKernelState({
              maxIterations: 4,
              strategy: "react-kernel",
              kernelType: "react",
              taskId: "cold-mcp-621",
            }),
            status: "acting",
            steps: [{ id: "t-1" as StepId, type: "thought", content: "call lazy/echo", timestamp: new Date() }],
            meta: {
              pendingNativeToolCalls: [{ id: "call-1", name: "lazy/echo", arguments: {} }],
              lastThought: "call lazy/echo",
              lastThinking: null,
            },
          };

          const ctx: KernelContext = {
            input: {
              task: "use lazy/echo",
              availableToolSchemas: [{ name: "file-read", description: "read", parameters: [] }],
              allToolSchemas: [{ name: "file-read", description: "read", parameters: [] }],
              allowedTools: ["file-read", "lazy/*"],
            } as KernelContext["input"],
            profile: CONTEXT_PROFILES["mid"],
            compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
            toolService: Option.some(toKernelTools(ts)),
            hooks: noopHooks,
            toolCallingDriver: new TextParseDriver(),
          };

          return yield* handleActing(state, ctx);
        }).pipe(Effect.provide(layer)),
      );

      expect(initializeCount).toBe(1);
      expect(callCount).toBe(1);
      const obs = result.steps.filter((s) => s.type === "observation").map((s) => s.content).join("\n");
      expect(obs).toContain("echoed-one-hop");
    } finally {
      server.stop(true);
    }
  }, 15000);

  it("still rejects <server>/<tool> when the server is NOT a registered lazy server", async () => {
    const layer = Layer.mergeAll(
      ToolServiceLive.pipe(Layer.provide(EventBusLive)),
      TestLLMServiceLayer(),
    );
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const ts = yield* ToolService;
        const state: KernelState = {
          ...initialKernelState({
            maxIterations: 4,
            strategy: "react-kernel",
            kernelType: "react",
            taskId: "unknown-mcp-621",
          }),
          status: "acting",
          steps: [{ id: "t-1" as StepId, type: "thought", content: "call bogus/echo", timestamp: new Date() }],
          meta: {
            pendingNativeToolCalls: [{ id: "call-1", name: "bogus/echo", arguments: {} }],
            lastThought: "call bogus/echo",
            lastThinking: null,
          },
        };
        const ctx: KernelContext = {
          input: {
            task: "use bogus/echo",
            availableToolSchemas: [{ name: "file-read", description: "read", parameters: [] }],
            allToolSchemas: [{ name: "file-read", description: "read", parameters: [] }],
          } as KernelContext["input"],
          profile: CONTEXT_PROFILES["mid"],
          compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
          toolService: Option.some(toKernelTools(ts)),
          hooks: noopHooks,
          toolCallingDriver: new TextParseDriver(),
        };
        return yield* handleActing(state, ctx);
      }).pipe(Effect.provide(layer)),
    );

    const obs = result.steps.filter((s) => s.type === "observation").map((s) => s.content).join("\n");
    expect(obs).toContain('Tool "bogus/echo" is not available');
  }, 15000);
});

describe("Issue #655 — human-approved tool call is never refused by repetitionGuard on resume", () => {
  it("runs all three calls to one gated tool with different arguments when each is approved", async () => {
    const executed: Array<Record<string, unknown>> = [];
    const policy = { mode: "detach" as const, tools: new Set(["risky-tool"]) };

    const toolService: Option.Option<ToolServiceInstance> = Option.some({
      execute: (req) =>
        Effect.sync(() => {
          executed.push({ ...(req.arguments as Record<string, unknown>) });
          return { success: true, result: "ok" };
        }),
      getTool: () => Effect.fail(new Error("no schema")),
      listTools: () => Effect.succeed([]),
    });

    const makeCtx = (decision?: { gateId: string; status: "approved" | "denied" }): KernelContext => ({
      input: {
        task: "call risky-tool three times",
        availableToolSchemas: [{ name: "risky-tool", description: "risky", parameters: [] }],
        allToolSchemas: [{ name: "risky-tool", description: "risky", parameters: [] }],
        approvalPolicy: policy,
        ...(decision ? { approvalDecision: decision } : {}),
      } as KernelContext["input"],
      profile: CONTEXT_PROFILES["mid"],
      compression: { budget: 800, previewItems: 3, autoStore: true, codeTransform: true },
      toolService,
      hooks: noopHooks,
      toolCallingDriver: new TextParseDriver(),
    });

    let state: KernelState = initialKernelState({
      maxIterations: 10,
      strategy: "react-kernel",
      kernelType: "react",
      taskId: "approved-repeat-655",
    });

    const payloads = [{ note: "first" }, { note: "second" }, { note: "third" }];
    for (let i = 0; i < payloads.length; i++) {
      // Model emits the gated call -> detach gate pauses for approval
      const paused = await Effect.runPromise(
        handleActing(
          {
            ...state,
            status: "acting",
            meta: {
              ...state.meta,
              pendingNativeToolCalls: [{ id: `call-${i + 1}`, name: "risky-tool", arguments: payloads[i]! }],
              lastThought: `call ${i + 1}`,
              lastThinking: null,
            },
          },
          makeCtx(),
        ).pipe(
          Effect.provideService(RunEnvelope, buildRunEnvelope({ approvalPolicy: policy })),
          Effect.provide(TestLLMServiceLayer()),
        ),
      );
      expect(paused.meta.terminatedBy).toBe("awaiting-approval");
      const gateId = paused.meta.awaitingApprovalFor?.gateId;
      expect(gateId).toBeTruthy();

      // Human approves -> resume re-entry executes the approved call
      const resumeCtx = makeCtx({ gateId: gateId!, status: "approved" });
      state = await Effect.runPromise(
        runApprovalResumeReentry({
          state: paused,
          effectiveInput: resumeCtx.input,
          currentContext: resumeCtx,
        }).pipe(
          Effect.provideService(
            RunEnvelope,
            buildRunEnvelope({
              approvalPolicy: policy,
              approvalDecision: { gateId: gateId!, status: "approved" },
            }),
          ),
          Effect.provide(TestLLMServiceLayer()),
        ),
      );
    }

    expect(executed).toEqual(payloads);
    const observations = state.steps.filter((s) => s.type === "observation").map((s) => s.content).join("\n");
    expect(observations).not.toContain("You have already called risky-tool");

    // Without approvalBypass, a 4th unapproved call with identical low-yield history is still checked by repetitionGuard.
    const unapprovedOutcome = repetitionGuard(
      { id: "call-4", name: "risky-tool", arguments: { note: "fourth" } },
      state,
      makeCtx().input,
    );
    expect(unapprovedOutcome.pass).toBe(false);
    if (!unapprovedOutcome.pass) {
      expect(unapprovedOutcome.guard).toBe("repetition_guard");
    }
  }, 15000);
});
