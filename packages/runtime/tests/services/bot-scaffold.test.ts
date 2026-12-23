import { describe, expect, test } from "bun:test";
import {
  BOT_BLUEPRINT_IDS,
  buildBotScaffold,
  validateBotScaffoldReadiness,
} from "../../src/services/bot-scaffold.js";

describe("bot-scaffold (7-capability standard blueprints & readiness)", () => {
  test("every blueprint builds a ready manifest covering all 7 standards", () => {
    for (const id of BOT_BLUEPRINT_IDS) {
      const manifest = buildBotScaffold(id);
      expect(manifest.bot.id).toBeTruthy();
      expect(manifest.triggers).toHaveLength(1);
      const t = manifest.triggers[0]!;
      expect(t.config.runContext).toBeTruthy();
      expect(t.config.delivery.target).toBeTruthy();
      expect(t.flowControl.precheckEnabled).toBe(true);
      expect(t.flowControl.dedupeKeyTemplate).toBeTruthy();
      expect(t.flowControl.maxConsecutiveFailures).toBeGreaterThan(0);

      const readiness = validateBotScaffoldReadiness({
        botId: manifest.bot.id,
        triggers: manifest.triggers,
      });
      expect(readiness.ready).toBe(true);
      expect(readiness.errors).toEqual([]);
      expect(readiness.warnings).toEqual([]);
    }
  });

  test("honours overrides for graceMs, precheckCommand, runContext, delivery, and target", () => {
    const manifest = buildBotScaffold("scheduled-digest-monitor", {
      id: "nightly-audit",
      name: "Nightly Audit",
      cron: "0 2 * * *",
      graceMs: 6 * 3_600_000,
      precheckCommand: "test -f /tmp/flag",
      precheckTimeoutMs: 3_000,
      runContext: "reuse-thread",
      effortOverride: "high",
      workspaceOverride: "/tmp/repo",
      deliveryTarget: "silent-unless-alert",
      letAutonomicReact: true,
    });
    const t = manifest.triggers[0]!;
    expect(manifest.bot.id).toBe("nightly-audit");
    expect(t.config.cron).toBe("0 2 * * *");
    expect(t.config.catchUp?.graceMs).toBe(6 * 3_600_000);
    expect(t.flowControl.precheckCommand).toBe("test -f /tmp/flag");
    expect(t.flowControl.precheckTimeoutMs).toBe(3_000);
    expect(t.config.runContext).toBe("reuse-thread");
    expect(t.config.effortOverride).toBe("high");
    expect(t.config.workspaceOverride).toBe("/tmp/repo");
    expect(t.config.delivery).toEqual({
      target: "silent-unless-alert",
      letAutonomicReact: true,
    });
  });

  test("validateBotScaffoldReadiness flags errors and warnings for half-baked configs", () => {
    const report = validateBotScaffoldReadiness({
      botId: "half-baked",
      triggers: [
        {
          name: "Bare webhook",
          kind: "webhook",
          flowControl: { precheckEnabled: false },
          promptTemplate: "",
        },
      ],
    });
    expect(report.ready).toBe(false);
    expect(report.errors.map((e) => e.code)).toEqual(["empty-prompt"]);
    expect(report.warnings.map((w) => w.code)).toEqual([
      "precheck-disabled",
      "missing-dedupe-key",
      "missing-run-context",
      "missing-delivery-target",
      "missing-guardrails",
    ]);
  });
});
