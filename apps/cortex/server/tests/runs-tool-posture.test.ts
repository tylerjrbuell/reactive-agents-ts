// Run: bun run repo test apps/cortex/server/tests/runs-tool-posture.test.ts
import { describe, expect, it } from "bun:test";
import type { Static } from "elysia";
import { Value } from "@sinclair/typebox/value";
import { RunConfigBody, runBodyToLaunchParams } from "../api/runs.js";
import { deskShellLease } from "../services/desk-run-shell.js";
import type { RunShellCredentials } from "../services/run-shell-lease.js";
import type { LaunchParams } from "../services/runner-service.js";

const body = (extra: Record<string, unknown>): Static<typeof RunConfigBody> =>
  ({ prompt: "go", provider: "test", ...extra }) as Static<typeof RunConfigBody>;

describe("POST /api/runs toolPosture", () => {
  for (const posture of ["read-only", "require-approval", "edits-only", "auto", "answer-for-me", "explicit"] as const) {
    it(`forwards "${posture}" into launch params`, () => {
      expect(runBodyToLaunchParams(body({ toolPosture: posture }), undefined).toolPosture).toBe(posture);
    });
  }

  it("omits toolPosture when the body sets none", () => {
    expect("toolPosture" in runBodyToLaunchParams(body({}), undefined)).toBe(false);
  });

  it("drops an unknown posture that slipped past the schema", () => {
    expect("toolPosture" in runBodyToLaunchParams(body({ toolPosture: "yolo" }), undefined)).toBe(false);
  });

  it("the body schema rejects an unknown posture and accepts the six literals", () => {
    expect(Value.Check(RunConfigBody, { prompt: "go", toolPosture: "yolo" })).toBe(false);
    expect(Value.Check(RunConfigBody, { prompt: "go", toolPosture: "read-only" })).toBe(true);
  });

  it("a desk run's shell token follows the requested posture (default explicit)", () => {
    const minted: string[] = [];
    const credentials: RunShellCredentials = {
      tokens: {
        mint: ({ posture }: { posture: string }) => {
          minted.push(posture);
          return { token: "t" };
        },
        revokeRun: () => {},
      } as unknown as RunShellCredentials["tokens"],
      cortexUrl: () => "http://localhost:0",
    };
    const options = { credentials: () => credentials };
    const withShell = (extra: Partial<LaunchParams>): LaunchParams => ({ prompt: "go", terminalTools: true, ...extra });

    deskShellLease(options, withShell({ toolPosture: "read-only" }), "run-1")?.begin();
    deskShellLease(options, withShell({}), "run-2")?.begin();
    expect(minted).toEqual(["read-only", "explicit"]);
  });
});
