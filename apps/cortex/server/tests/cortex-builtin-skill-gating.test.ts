// Run: bun run repo test apps/cortex/server/tests/cortex-builtin-skill-gating.test.ts
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { discoverSkills, makeSkillResolverService, SkillResolverService } from "@reactive-agents/reactive-intelligence";
import type { PolicyOptions } from "@reactive-agents/runtime";
import { cortexAgentBuilder, type BuildCortexAgentParams } from "../services/build-cortex-agent.js";
import {
  isToolPermittedByPolicy,
  permittedBuiltinCortexSkillNames,
} from "../services/cortex-builtin-skill-gating.js";
import { buildToolPosturePolicy } from "../services/tool-posture.js";
import {
  cortexBuiltinSkillsDir,
  cortexFilteredBuiltinSkillsDir,
  getCortexAppRoot,
} from "../services/skill-directories.js";

let emptyWs: string;
beforeAll(() => {
  emptyWs = mkdtempSync(join(tmpdir(), "cortex-skill-gating-"));
});
afterAll(() => {
  rmSync(emptyWs, { recursive: true, force: true });
});

function fakeExtraTool(name: string) {
  return {
    definition: {
      name,
      description: `Fake ${name}`,
      parameters: [],
      riskLevel: "low" as const,
      timeoutMs: 5000,
      requiresApproval: false,
      source: "function" as const,
    },
    handler: () => {
      throw new Error("not executed");
    },
  };
}

async function discoveredSkillNames(params: BuildCortexAgentParams): Promise<string[]> {
  const cfg = (await cortexAgentBuilder(params)).toConfig();
  const root = cfg.tools?.workspace ?? process.cwd();
  const found = discoverSkills(root, cfg.skills?.paths ?? [], {
    ...(cfg.skills?.workspace === false ? { workspace: false } : {}),
    global: cfg.skills?.global === true,
  });
  return found.skills.map((s) => s.name).sort();
}

describe("Item 251 — posture-filtered built-in cortex-* skill gating", () => {
  it("Explicit posture with only web-search offers ZERO cortex-* skills even when root is apps/cortex", async () => {
    const names = await discoveredSkillNames({
      provider: "test",
      model: "test-model",
      tools: ["web-search"],
      workspace: getCortexAppRoot(),
      skills: { paths: [] },
    });
    expect(names.filter((n) => n.startsWith("cortex-"))).toEqual([]);
  });

  it("strips raw cortexBuiltinSkillsDir from skills.paths when no Cortex host tools are attached", async () => {
    const names = await discoveredSkillNames({
      provider: "test",
      model: "test-model",
      tools: ["file-read", "list-directory"],
      workspace: emptyWs,
      skills: { paths: [cortexBuiltinSkillsDir()] },
    });
    expect(names.filter((n) => n.startsWith("cortex-"))).toEqual([]);
  });

  it("offers ONLY cortex-orchestration when only autonomics tools are attached and permitted", async () => {
    const names = await discoveredSkillNames({
      provider: "test",
      model: "test-model",
      workspace: emptyWs,
      skills: { paths: [] },
      extraTools: [fakeExtraTool("list_autonomics"), fakeExtraTool("create_autonomic")],
    });
    expect(names).toEqual(["cortex-orchestration"]);
  });

  it("offers ONLY the matching desk skill when its host tools are attached, and excludes cortex-settings-readonly by default", async () => {
    const names = await discoveredSkillNames({
      provider: "test",
      model: "test-model",
      workspace: emptyWs,
      skills: { paths: [] },
      extraTools: [fakeExtraTool("get_cortex_settings_summary")],
    });
    expect(names).toEqual(["cortex-settings"]);
  });

  it("includes legacy cortex-settings-readonly ONLY when explicitly pinned AND cortex-settings tools are permitted", () => {
    const extraTools = [fakeExtraTool("get_cortex_settings_summary")];
    expect(permittedBuiltinCortexSkillNames({ extraTools })).toEqual(["cortex-settings"]);
    expect(
      permittedBuiltinCortexSkillNames({
        extraTools,
        explicitPins: ["cortex-settings-readonly"],
      }),
    ).toEqual(["cortex-settings", "cortex-settings-readonly"]);
    expect(
      permittedBuiltinCortexSkillNames({
        extraTools: [],
        explicitPins: ["cortex-settings-readonly"],
      }),
    ).toEqual([]);
  });

  it("withholds a built-in cortex-* skill when toolPolicy denies all of its attached tools", () => {
    const denyAll: PolicyOptions = {
      tools: { defaultAction: "deny", rules: {} },
    };
    const denyCreateWildcard: PolicyOptions = {
      tools: {
        defaultAction: "allow",
        rules: { "create_*": { action: "deny", reason: "read-only" } },
      },
    };
    expect(isToolPermittedByPolicy("create_autonomic", denyAll)).toBe(false);
    expect(isToolPermittedByPolicy("create_autonomic", denyCreateWildcard)).toBe(false);
    expect(
      permittedBuiltinCortexSkillNames({
        extraTools: [fakeExtraTool("create_autonomic")],
        toolPolicy: denyCreateWildcard,
      }),
    ).toEqual([]);
  });

  it("withholds cortex-orchestration in read-only posture even when read-only autonomics tools are attached (F3)", () => {
    expect(
      permittedBuiltinCortexSkillNames({
        extraTools: [fakeExtraTool("list_autonomics"), fakeExtraTool("list_triggers")],
        toolPosture: "read-only",
        explicitPins: ["cortex-orchestration"],
      }),
    ).toEqual([]);

    expect(
      permittedBuiltinCortexSkillNames({
        extraTools: [fakeExtraTool("list_autonomics"), fakeExtraTool("get_bot_team")],
        toolPolicy: buildToolPosturePolicy("read-only"),
        explicitPins: ["cortex-orchestration"],
      }),
    ).toEqual([]);
  });

  it("returns undefined from cortexFilteredBuiltinSkillsDir for an empty allowlist", () => {
    expect(cortexFilteredBuiltinSkillsDir([])).toBeUndefined();
  });

  it("tightened built-in SKILL.md descriptions never false-positive auto-activate on generic workspace/file prompts", async () => {
    const resolverLayer = makeSkillResolverService({
      customPaths: [cortexBuiltinSkillsDir()],
      agentId: "test-agent",
      projectRoot: emptyWs,
      includeWorkspace: false,
      includeGlobal: false,
    });

    const prompts = [
      "Read package.json in the workspace root and list the project name and 3 scripts from it. Use your file tools directly.",
      "First list the files and folders in the current directory using list-directory, then read package.json using file-read.",
      "Inspect the files in this workspace and summarize the scripts in package.json.",
    ];
    for (const prompt of prompts) {
      const resolved = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* SkillResolverService;
          return yield* svc.resolve({
            taskDescription: prompt,
            modelId: "mimo-v2.6:latest",
            agentId: "test-agent",
            root: emptyWs,
          });
        }).pipe(Effect.provide(resolverLayer)),
      );
      const activated = resolved.autoActivate
        .map((s) => s.name)
        .filter((n) => n !== "cortex-settings-readonly");
      expect(activated).toEqual([]);
    }
  });
});
