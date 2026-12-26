// Run: bun test apps/cortex/server/tests/item-348-autonomics-fixes.test.ts --timeout 15000
import { describe, expect, it } from "bun:test";
import { openDatabase } from "../db/schema.js";
import {
  gatewayConfigToBuildParams,
  resolveGatewayRunPrompt,
} from "../services/gateway-process-manager.js";
import { createAutonomic, updateAutonomic, type AutonomicsGateway } from "../services/autonomics.js";
import { resolveToolPostureBundle } from "../services/tool-posture.js";

function makeGateway(): AutonomicsGateway {
  return {
    listProcesses: () => [],
    startProcess: () => {},
    stopProcess: () => {},
    agentRemoved: () => {},
    triggerNow: async (agentId) => ({ runId: "r1", agentId }),
  };
}

describe("Item 348: Cortex autonomic prompt fallback, workspace cwd, and headless auto posture", () => {
  it("resolveGatewayRunPrompt never falls back to generic placeholder when prompt/task/description/systemPrompt exists", () => {
    expect(resolveGatewayRunPrompt({ prompt: "  Check open PRs  ", systemPrompt: "System" })).toBe("Check open PRs");
    expect(resolveGatewayRunPrompt({ prompt: "   ", task: "Audit CI failures" })).toBe("Audit CI failures");
    expect(
      resolveGatewayRunPrompt({
        prompt: "",
        autonomic: { manifest: { description: "Daily PR guard check for CI regressions" } },
      }),
    ).toBe("Daily PR guard check for CI regressions");
    expect(resolveGatewayRunPrompt({ description: "Monitor scheduled digest" })).toBe("Monitor scheduled digest");
    expect(resolveGatewayRunPrompt({ systemPrompt: "You are a PR guard monitoring open PRs." })).toBe(
      "You are a PR guard monitoring open PRs.",
    );
    expect(resolveGatewayRunPrompt({})).toBe("Execute your assigned task.");
  });

  it("createAutonomic and updateAutonomic persist workspace and gatewayConfigToBuildParams forwards it", async () => {
    const db = openDatabase(":memory:");
    const gw = makeGateway();

    const created = await createAutonomic(db, gw, {
      id: "pr-guard",
      name: "PR Guard",
      provider: "test",
      toolPosture: "auto",
      workspace: "/tmp/test-repo-ws",
      prompt: "Check open PRs",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.entry.workspace).toBe("/tmp/test-repo-ws");

    const updated = await updateAutonomic(db, gw, "pr-guard", {
      workspace: "/tmp/test-repo-ws-2",
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.entry.workspace).toBe("/tmp/test-repo-ws-2");

    const paramsFromConfig = gatewayConfigToBuildParams({
      agentId: "pr-guard",
      name: "PR Guard",
      config: { provider: "test", workspace: "/tmp/test-repo-ws-2" },
      mcpConfigs: [],
    });
    expect(paramsFromConfig.workspace).toBe("/tmp/test-repo-ws-2");

    const paramsFromManifest = gatewayConfigToBuildParams({
      agentId: "pr-guard",
      name: "PR Guard",
      config: {
        provider: "test",
        autonomic: { manifest: { workspace: "/tmp/manifest-repo-ws" } },
      },
      mcpConfigs: [],
    });
    expect(paramsFromManifest.workspace).toBe("/tmp/manifest-repo-ws");
  });

  it("headless auto posture does not fail-close read-only shell-execute via explicit approvalPolicy.tools", () => {
    const db = openDatabase(":memory:");
    const bundle = resolveToolPostureBundle(
      {
        provider: "test",
        toolPosture: "auto",
        approvalPolicy: {
          mode: "block",
          tools: ["file-write", "file-edit", "shell-execute", "code-execute"],
        },
      },
      db,
      { headless: true },
    );
    expect(bundle.posture).toBe("auto");
    // Auto posture's toolPolicy allows read/write and gates destructive/unknown shell commands;
    // shell-execute must not be unconditionally forced into approvalPolicy.tools.
    expect(bundle.toolPolicy?.tools?.effects?.read?.action).toBe("allow");
    expect(bundle.toolPolicy?.tools?.effects?.destructive?.action).toBe("require-approval");
    expect(bundle.toolPolicy?.tools?.effects?.unknown?.action).toBe("require-approval");
    expect(bundle.approvalPolicy?.tools ?? []).not.toContain("shell-execute");
  });
});
