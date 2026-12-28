/**
 * Env-isolation test (#614): setting `REACTIVE_AGENTS_HOME` at runtime
 * redirects runtime state paths (run-store default dir, auto-shadow
 * `judgment-shadow.db`, and gateway schedules dir) away from the real
 * `~/.reactive-agents` without caching at module load time.
 */
import { describe, expect, test, afterEach } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { ReactiveAgents } from "../src/builder.js";
import { buildAgent } from "../src/builder/build/build-agent.js";
import { asBuilderState } from "../src/builder/withers/_state.js";
import type { ReactiveAgent } from "../src/reactive-agent.js";
import { scheduleStorePath } from "../src/runtime-gateway-layer.js";
import type { RuntimeOptions } from "../src/runtime-types.js";
import { defaultDurableRunsDir } from "../src/services/run-store.js";

const ENV_KEYS = [
  "REACTIVE_AGENTS_HOME",
  "REACTIVE_AGENTS_RUNS_DIR",
  "REACTIVE_AGENTS_SHADOW_DB",
  "REACTIVE_AGENTS_AUTO_SHADOW",
  "REACTIVE_AGENTS_NO_AUTO_SHADOW",
  "NODE_ENV",
] as const;

const savedEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];

function setEnv(key: (typeof ENV_KEYS)[number], value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ra-runtime-home-iso-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const [k, v] of savedEnv.entries()) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("REACTIVE_AGENTS_HOME runtime env isolation (#614)", () => {
  const realDefaultBase = join(homedir(), ".reactive-agents");

  test("defaultDurableRunsDir resolves under REACTIVE_AGENTS_HOME dynamically at call time", () => {
    setEnv("REACTIVE_AGENTS_RUNS_DIR", undefined);
    const homeA = makeTempHome();
    const homeB = makeTempHome();

    setEnv("REACTIVE_AGENTS_HOME", homeA);
    const dirA = defaultDurableRunsDir("iso-agent");
    expect(dirA).toBe(join(homeA, "iso-agent"));
    expect(dirA.startsWith(realDefaultBase)).toBe(false);

    // Dynamic re-evaluation after module load
    setEnv("REACTIVE_AGENTS_HOME", homeB);
    const dirB = defaultDurableRunsDir("iso-agent");
    expect(dirB).toBe(join(homeB, "iso-agent"));
    expect(dirB).not.toBe(dirA);
  });

  test("scheduleStorePath resolves under REACTIVE_AGENTS_HOME dynamically at call time", () => {
    setEnv("NODE_ENV", "production");
    const homeA = makeTempHome();
    const homeB = makeTempHome();
    const opts = { agentId: "iso-sched", provider: "anthropic" } as RuntimeOptions;

    setEnv("REACTIVE_AGENTS_HOME", homeA);
    const pathA = scheduleStorePath(opts);
    expect(pathA).toBe(join(homeA, "schedules", "iso-sched", "schedules.db"));
    expect(pathA?.startsWith(realDefaultBase)).toBe(false);
    expect(existsSync(join(homeA, "schedules", "iso-sched"))).toBe(true);

    // Dynamic re-evaluation after module load
    setEnv("REACTIVE_AGENTS_HOME", homeB);
    const pathB = scheduleStorePath(opts);
    expect(pathB).toBe(join(homeB, "schedules", "iso-sched", "schedules.db"));
    expect(existsSync(join(homeB, "schedules", "iso-sched"))).toBe(true);
  });

  test("buildAgent auto-shadow judgment-shadow.db resolves under REACTIVE_AGENTS_HOME dynamically", async () => {
    setEnv("REACTIVE_AGENTS_SHADOW_DB", undefined);
    setEnv("REACTIVE_AGENTS_NO_AUTO_SHADOW", undefined);
    const homeA = makeTempHome();
    const homeB = makeTempHome();

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL) =>
      new Response(JSON.stringify({ models: [{ name: "nimble:latest" }] }), {
        status: 200,
      })) as typeof fetch;

    const resolveShadowPath = async (home: string): Promise<string | undefined> => {
      setEnv("REACTIVE_AGENTS_HOME", home);
      const builder = ReactiveAgents.create()
        .withName("iso-shadow")
        .withProvider("test")
        .withModel("test-model")
        .withJudgment({ shadow: true, baseUrl: "http://fake.invalid" });
      const state = asBuilderState(builder);
      let observed: string | undefined;
      await buildAgent({
        state,
        buildEffect: () =>
          Effect.sync(() => {
            observed = state._judgmentShadowDbPath;
            return {} as ReactiveAgent;
          }),
      });
      return observed;
    };

    try {
      const pathA = await resolveShadowPath(homeA);
      expect(pathA).toBe(join(homeA, "judgment-shadow.db"));
      expect(pathA?.startsWith(realDefaultBase)).toBe(false);

      // Dynamic re-evaluation after module load
      const pathB = await resolveShadowPath(homeB);
      expect(pathB).toBe(join(homeB, "judgment-shadow.db"));
      expect(pathB).not.toBe(pathA);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
