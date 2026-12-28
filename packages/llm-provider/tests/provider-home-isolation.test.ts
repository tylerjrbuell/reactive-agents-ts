// Run: bun run repo test packages/llm-provider/tests/provider-home-isolation.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Either } from "effect";
import {
  defaultProviderKeysDir,
  openProviderKeyStore,
  PROVIDER_KEYS_DIR_ENV,
  PROVIDER_KEYS_FILE,
  resolveProviderKeysDir,
  SECRET_KEY_FILE,
} from "../src/provider-key-store.js";
import { resolveProviderKey } from "../src/provider-key-resolve.js";
import {
  clearCalibrationCache,
  loadCalibration,
} from "../src/calibration.js";
import { commitCalibration } from "../src/calibration-runner.js";
import {
  getCapabilityStore,
  setCapabilityStore,
  setCapabilityStoreDirForTesting,
} from "../src/capability-store.js";
import {
  CURRENT_PROBE_VERSION,
  fallbackCapability,
  type Capability,
} from "../src/capability.js";

const SAVED_ENV_KEYS = [
  "REACTIVE_AGENTS_HOME",
  "REACTIVE_AGENTS_KEYS_DIR",
  "REACTIVE_AGENTS_CAPABILITY_STORE_DIR",
  "REACTIVE_AGENTS_CAPABILITY_STORE_DISABLE",
] as const;

const TEST_API_KEY = "sk-isolation-TESTSECRET-0123456789-z9y8";

describe("REACTIVE_AGENTS_HOME env isolation in @reactive-agents/llm-provider", () => {
  let tempHome: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const k of SAVED_ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    tempHome = mkdtempSync(join(tmpdir(), "ra-llm-home-iso-"));
    clearCalibrationCache();
    setCapabilityStore(null);
    setCapabilityStoreDirForTesting(null);
  });

  afterEach(() => {
    for (const k of SAVED_ENV_KEYS) {
      if (savedEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = savedEnv[k];
      }
    }
    clearCalibrationCache();
    setCapabilityStore(null);
    setCapabilityStoreDirForTesting(null);
    rmSync(tempHome, { recursive: true, force: true });
  });

  it("isolates defaultProviderKeysDir and openProviderKeyStore reads/writes under REACTIVE_AGENTS_HOME", () => {
    process.env.REACTIVE_AGENTS_HOME = tempHome;

    const expectedKeysDir = join(tempHome, "keys");
    expect(defaultProviderKeysDir()).toBe(expectedKeysDir);
    expect(resolveProviderKeysDir()).toBe(expectedKeysDir);

    const store = openProviderKeyStore();
    expect(store.dir).toBe(expectedKeysDir);

    const written = store.set("anthropic", TEST_API_KEY);
    expect(Either.isRight(written)).toBe(true);
    expect(existsSync(join(expectedKeysDir, SECRET_KEY_FILE))).toBe(true);
    expect(existsSync(join(expectedKeysDir, PROVIDER_KEYS_FILE))).toBe(true);

    const resolved = resolveProviderKey("anthropic", {
      env: { REACTIVE_AGENTS_HOME: tempHome },
    });
    expect(resolved.source).toBe("stored");
    expect(resolved.apiKey).toBe(TEST_API_KEY);
  }, 15000);

  it("honors REACTIVE_AGENTS_HOME in resolveProviderKeysDir(env) while keeping REACTIVE_AGENTS_KEYS_DIR precedence", () => {
    const explicitKeysDir = join(tempHome, "custom-keys");

    expect(resolveProviderKeysDir({ REACTIVE_AGENTS_HOME: tempHome })).toBe(
      join(tempHome, "keys"),
    );
    expect(
      resolveProviderKeysDir({
        REACTIVE_AGENTS_HOME: tempHome,
        [PROVIDER_KEYS_DIR_ENV]: "   ",
      }),
    ).toBe(join(tempHome, "keys"));
    expect(
      resolveProviderKeysDir({
        REACTIVE_AGENTS_HOME: tempHome,
        [PROVIDER_KEYS_DIR_ENV]: explicitKeysDir,
      }),
    ).toBe(explicitKeysDir);
  }, 15000);

  it("isolates calibration commitCalibration and loadCalibration under REACTIVE_AGENTS_HOME", async () => {
    process.env.REACTIVE_AGENTS_HOME = tempHome;
    const modelId = "iso-test-model:7b";

    const outcome = await commitCalibration({
      modelId,
      calibratedAt: "2026-12-28T00:00:00.000Z",
      probeVersion: 3,
      runsAveraged: 3,
      fields: {
        steeringCompliance: "hybrid",
        parallelCallCapability: "reliable",
        observationHandling: "uses-recall",
        systemPromptAttention: "strong",
        optimalToolResultChars: 2400,
        toolCallDialect: "native-fc",
      },
    });

    expect(outcome.ok).toBe(true);
    const expectedPath = join(tempHome, "calibrations", "iso-test-model-7b.json");
    expect(outcome.path).toBe(expectedPath);
    expect(existsSync(expectedPath)).toBe(true);

    clearCalibrationCache();
    const loaded = loadCalibration(modelId);
    expect(loaded).toBeDefined();
    expect(loaded?.optimalToolResultChars).toBe(2400);
  }, 15000);

  it("isolates default capability-store reads/writes under REACTIVE_AGENTS_HOME", () => {
    process.env.REACTIVE_AGENTS_HOME = tempHome;

    const cap: Capability = {
      ...fallbackCapability("ollama", "iso-cap-model:1b"),
      maxContextTokens: 8192,
      recommendedNumCtx: 8192,
      toolCallDialect: "native-fc",
      source: "probe",
      probeVersion: CURRENT_PROBE_VERSION,
    };

    const store = getCapabilityStore();
    store.saveCapability(cap);

    const capDir = join(tempHome, "capabilities");
    expect(existsSync(capDir)).toBe(true);
    expect(readdirSync(capDir).length).toBe(1);

    const loaded = store.loadCapability("ollama", "iso-cap-model:1b");
    expect(loaded?.maxContextTokens).toBe(8192);
  }, 15000);
});
