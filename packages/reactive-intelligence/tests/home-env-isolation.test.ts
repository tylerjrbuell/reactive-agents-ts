import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalibrationStore } from "../src/calibration/calibration-store.js";
import { fetchCommunityProfile } from "../src/calibration/community-profile-client.js";
import {
  appendObservation,
  normalizeModelIdForFile,
  observationsPath,
} from "../src/calibration/observations-store.js";
import { BanditStore } from "../src/learning/bandit-store.js";
import { skillScanPaths } from "../src/skills/skill-registry.js";
import { getOrCreateInstallId } from "../src/telemetry/install-id.js";

describe("REACTIVE_AGENTS_HOME env isolation", () => {
  let prevEnv: string | undefined;
  let tempRoot: string;

  beforeEach(() => {
    prevEnv = process.env.REACTIVE_AGENTS_HOME;
    tempRoot = mkdtempSync(join(tmpdir(), "ri-home-isolation-"));
  });

  afterEach(() => {
    if (prevEnv === undefined) {
      delete process.env.REACTIVE_AGENTS_HOME;
    } else {
      process.env.REACTIVE_AGENTS_HOME = prevEnv;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("redirects install-id dynamically across REACTIVE_AGENTS_HOME changes without module-load caching", () => {
    const dirA = join(tempRoot, "home-a");
    const dirB = join(tempRoot, "home-b");

    process.env.REACTIVE_AGENTS_HOME = dirA;
    const idA = getOrCreateInstallId();
    expect(existsSync(join(dirA, "install-id"))).toBe(true);
    expect(readFileSync(join(dirA, "install-id"), "utf-8").trim()).toBe(idA);

    process.env.REACTIVE_AGENTS_HOME = dirB;
    const idB = getOrCreateInstallId();
    expect(existsSync(join(dirB, "install-id"))).toBe(true);
    expect(readFileSync(join(dirB, "install-id"), "utf-8").trim()).toBe(idB);
    expect(idB).not.toBe(idA);
  });

  it("redirects CalibrationStore default path and ~/.reactive-agents/calibration.db to REACTIVE_AGENTS_HOME", () => {
    const dirA = join(tempRoot, "cal-a");
    process.env.REACTIVE_AGENTS_HOME = dirA;
    const storeA = new CalibrationStore();
    storeA.save({
      modelId: "test-model-a",
      calibrationScores: [0.2],
      sampleCount: 1,
      highEntropyThreshold: 0.7,
      convergenceThreshold: 0.2,
      calibrated: false,
      lastUpdated: Date.now(),
      driftDetected: false,
    });
    expect(existsSync(join(dirA, "calibration.db"))).toBe(true);

    const dirB = join(tempRoot, "cal-b");
    process.env.REACTIVE_AGENTS_HOME = dirB;
    const storeB = new CalibrationStore("~/.reactive-agents/calibration.db");
    storeB.save({
      modelId: "test-model-b",
      calibrationScores: [0.3],
      sampleCount: 1,
      highEntropyThreshold: 0.7,
      convergenceThreshold: 0.2,
      calibrated: false,
      lastUpdated: Date.now(),
      driftDetected: false,
    });
    expect(existsSync(join(dirB, "calibration.db"))).toBe(true);
  });

  it("redirects BanditStore ~/.reactive-agents/calibration.db to REACTIVE_AGENTS_HOME", () => {
    const dir = join(tempRoot, "bandit-home");
    process.env.REACTIVE_AGENTS_HOME = dir;
    const store = new BanditStore("~/.reactive-agents/calibration.db");
    try {
      store.save({
        contextBucket: "m:general",
        armId: "reactive",
        alpha: 2,
        beta: 1,
        pulls: 1,
      });
    } finally {
      store.close();
    }
    expect(existsSync(join(dir, "calibration.db"))).toBe(true);
  });

  it("redirects community-profile-client cache directory to REACTIVE_AGENTS_HOME", async () => {
    const dir = join(tempRoot, "profiles-home");
    process.env.REACTIVE_AGENTS_HOME = dir;

    const modelId = "test:model-1b";
    const profile = await fetchCommunityProfile(modelId, {
      endpoint: "https://example.invalid/v1/profiles",
      fetchImpl: async () =>
        new Response(JSON.stringify({ steeringCompliance: "hybrid" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    expect(profile).toEqual({ steeringCompliance: "hybrid" });
    const expectedCacheFile = join(
      dir,
      "community-profiles",
      `${normalizeModelIdForFile(modelId)}.json`,
    );
    expect(existsSync(expectedCacheFile)).toBe(true);
  });

  it("redirects observations-store to REACTIVE_AGENTS_HOME", () => {
    const dir = join(tempRoot, "obs-home");
    process.env.REACTIVE_AGENTS_HOME = dir;

    const modelId = "test:obs-model";
    const expected = join(dir, "observations", `${normalizeModelIdForFile(modelId)}.json`);
    expect(observationsPath(modelId)).toBe(expected);

    appendObservation(modelId, {
      at: new Date().toISOString(),
      parallelTurnCount: 1,
      totalTurnCount: 1,
      dialect: "native-fc",
      classifierRequired: [],
      classifierActuallyCalled: [],
      subagentInvoked: 0,
      subagentSucceeded: 0,
      argValidityRate: 1,
    });
    expect(existsSync(expected)).toBe(true);
  });

  it("redirects global skillScanPaths ~/.reactive-agents/skills to REACTIVE_AGENTS_HOME", () => {
    const dir = join(tempRoot, "skills-home");
    process.env.REACTIVE_AGENTS_HOME = dir;

    const paths = skillScanPaths(tempRoot, [], { global: true });
    expect(paths).toContain(join(dir, "skills"));
  });
});
