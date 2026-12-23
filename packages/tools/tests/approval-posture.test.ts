import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  APPROVAL_POSTURES,
  makeToolPolicyGate,
  narrowApprovalPosture,
  resolvePosturePolicyConfig,
  type ApprovalPosture,
  type ToolPolicyAction,
  type ToolPolicyConfig,
} from "../src/index.js";
import type { ToolEffect } from "../src/read-only.js";

const decide = (
  config: ToolPolicyConfig,
  toolName: string,
  effect: ToolEffect,
): ToolPolicyAction =>
  Effect.runSync(
    Effect.gen(function* () {
      const gate = yield* makeToolPolicyGate(config);
      const d = yield* gate.evaluate({
        toolName,
        riskLevel: undefined,
        requiresApproval: false,
        arguments: {},
        agentId: "a",
        sessionId: "s",
        effect,
      });
      return d.decision;
    }),
  );

const EFFECTS: readonly ToolEffect[] = ["read", "write", "destructive", "unknown"];

const MATRIX: Record<ApprovalPosture, Record<ToolEffect, ToolPolicyAction>> = {
  "read-only": { read: "allow", write: "deny", destructive: "deny", unknown: "deny" },
  "require-approval": {
    read: "allow",
    write: "require-approval",
    destructive: "require-approval",
    unknown: "require-approval",
  },
  "edits-only": {
    read: "allow",
    write: "require-approval",
    destructive: "require-approval",
    unknown: "require-approval",
  },
  auto: { read: "allow", write: "allow", destructive: "require-approval", unknown: "require-approval" },
  "answer-for-me": {
    read: "allow",
    write: "allow",
    destructive: "require-approval",
    unknown: "require-approval",
  },
};

describe("approval postures", () => {
  it("orders postures most restrictive to most permissive", () => {
    expect([...APPROVAL_POSTURES]).toEqual([
      "read-only",
      "require-approval",
      "edits-only",
      "auto",
      "answer-for-me",
    ]);
  });

  for (const posture of APPROVAL_POSTURES) {
    for (const effect of EFFECTS) {
      it(`${posture} x ${effect} -> ${MATRIX[posture][effect]}`, () => {
        expect(decide(resolvePosturePolicyConfig(posture), "some-tool", effect)).toBe(
          MATRIX[posture][effect],
        );
      });
    }
  }

  it("applies the same via ToolPolicyConfig.posture", () => {
    expect(decide({ posture: "auto" }, "t", "destructive")).toBe("require-approval");
    expect(decide({ posture: "read-only" }, "t", "write")).toBe("deny");
  });

  it("postures keep defaultAction allow|deny with an exhaustive effects table", () => {
    for (const posture of APPROVAL_POSTURES) {
      const cfg = resolvePosturePolicyConfig(posture);
      expect(cfg.defaultAction).toBe("deny");
      expect(Object.keys(cfg.effects ?? {}).sort()).toEqual([...EFFECTS].sort());
    }
    expect(resolvePosturePolicyConfig("require-approval").effects?.unknown?.action).toBe(
      "require-approval",
    );
  });

  it("unclassified calls (no effect) fail closed via defaultAction deny", () => {
    const gate = (p: ApprovalPosture) =>
      Effect.runSync(
        Effect.gen(function* () {
          const g = yield* makeToolPolicyGate({ posture: p });
          return (yield* g.evaluate({
            toolName: "t",
            riskLevel: undefined,
            requiresApproval: false,
            arguments: {},
            agentId: "a",
            sessionId: "s",
          })).decision;
        }),
      );
    expect(gate("read-only")).toBe("deny");
    expect(gate("require-approval")).toBe("deny");
    expect(gate("auto")).toBe("deny");
  });

  it("auto with allowWorkspaceWrites=false pauses writes", () => {
    const cfg = resolvePosturePolicyConfig("auto", { allowWorkspaceWrites: false });
    expect(decide(cfg, "t", "write")).toBe("require-approval");
    expect(decide(cfg, "t", "read")).toBe("allow");
  });

  describe("edits-only", () => {
    const cfg = resolvePosturePolicyConfig("edits-only");
    it("allows file-edit and file-write", () => {
      expect(decide(cfg, "file-edit", "write")).toBe("allow");
      expect(decide(cfg, "file-write", "write")).toBe("allow");
    });
    it("pauses shell-execute, external writes, destructive and unknown", () => {
      expect(decide(cfg, "shell-execute", "write")).toBe("require-approval");
      expect(decide(cfg, "http-post", "write")).toBe("require-approval");
      expect(decide(cfg, "file-edit-x", "write")).toBe("require-approval");
      expect(decide(cfg, "other", "destructive")).toBe("require-approval");
      expect(decide(cfg, "other", "unknown")).toBe("require-approval");
    });
    it("editToolNames are exact names, never globs", () => {
      const c = resolvePosturePolicyConfig("edits-only", { editToolNames: ["my-edit", "ed-*"] });
      expect(decide(c, "my-edit", "write")).toBe("allow");
      expect(decide(c, "ed-other", "write")).toBe("require-approval");
    });
  });

  describe("override precedence exact > glob > effect > posture", () => {
    it("exact beats glob beats effect beats posture", () => {
      const config: ToolPolicyConfig = {
        posture: "read-only",
        effects: { write: { action: "require-approval" } },
        rules: { "db-*": { action: "deny" }, "db-migrate": { action: "allow" } },
      };
      expect(decide(config, "db-migrate", "write")).toBe("allow");
      expect(decide(config, "db-other", "write")).toBe("deny");
      expect(decide(config, "plain", "write")).toBe("require-approval");
      expect(decide(config, "plain", "destructive")).toBe("deny");
      expect(decide(config, "plain", "read")).toBe("allow");
    });
    it("caller rules override preset rules and caller defaultAction wins", () => {
      const config: ToolPolicyConfig = {
        posture: "edits-only",
        rules: { "file-edit": { action: "deny" } },
        defaultAction: "allow",
      };
      expect(decide(config, "file-edit", "write")).toBe("deny");
      expect(decide(config, "file-write", "write")).toBe("allow");
    });
  });

  describe("narrowApprovalPosture", () => {
    for (const parent of APPROVAL_POSTURES) {
      for (const child of APPROVAL_POSTURES) {
        const pi = APPROVAL_POSTURES.indexOf(parent);
        const ci = APPROVAL_POSTURES.indexOf(child);
        const expected = ci <= pi ? child : parent;
        it(`${parent} / ${child} -> ${expected}`, () => {
          expect(narrowApprovalPosture(parent, child)).toBe(expected);
        });
      }
    }
  });
});
