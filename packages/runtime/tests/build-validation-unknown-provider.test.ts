// Run: bun test packages/runtime/tests/build-validation-unknown-provider.test.ts --timeout 15000
//
// A provider name the framework does not know (the typo "antropic") is named
// at build time: a warning by default, a BuildValidationError failure under
// `.withStrictValidation()`. Known names, the "custom" name and an agent whose
// LLM service was replaced with `.withReplayLLM()` are never flagged.
import { describe, test, expect } from "bun:test";
import { Layer, Schema } from "effect";
import { LLMProviderType, LLMService, TestLLMService } from "@reactive-agents/llm-provider";
import { ReactiveAgents, type ProviderName } from "../src";
import { ProviderNameSchema } from "../src/agent-config.js";
import {
  BuildValidationError,
  KNOWN_PROVIDER_NAMES,
  unknownProviderMessage,
  validateBuild,
} from "../src/build-validation.js";

type BuildProvider = Parameters<typeof validateBuild>[0];
/** A name the type system would reject, as a JavaScript caller or a config file passes it. */
const untyped = (name: string): BuildProvider => name as BuildProvider;
/** The same, typed for `.withProvider()` (whose union has no "custom"). */
const untypedForBuilder = (name: string): ProviderName => name as ProviderName;

const UNKNOWN = /Unknown provider/;

const captureWarnings = async (run: () => Promise<void>): Promise<string[]> => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (msg: string) => warnings.push(String(msg));
  try {
    await run();
  } finally {
    console.warn = origWarn;
  }
  return warnings;
};

describe("build validation names an unknown provider", () => {
  test("a typo warns by default: names the value, the known names, the nearest match and .withProvider()", () => {
    const { warnings, errors } = validateBuild(untyped("antropic"), undefined, "unknown", false, false);
    expect(errors).toEqual([]);
    const hit = warnings.filter((w) => UNKNOWN.test(w));
    expect(hit.length).toBe(1);
    expect(hit[0]).toContain('"antropic"');
    expect(hit[0]).toContain('Did you mean "anthropic"?');
    expect(hit[0]).toContain(".withProvider(");
    for (const name of KNOWN_PROVIDER_NAMES) expect(hit[0]).toContain(name);
  });

  test("build() succeeds with the warning by default", async () => {
    const warnings = await captureWarnings(async () => {
      const agent = await ReactiveAgents.create().withProvider(untypedForBuilder("antropic")).build();
      await agent.dispose();
    });
    expect(warnings.some((w) => w.includes('Unknown provider "antropic"'))).toBe(true);
  });

  test("under strict validation the typo is a BuildValidationError failure", async () => {
    let caught: unknown;
    try {
      await ReactiveAgents.create().withProvider(untypedForBuilder("antropic")).withStrictValidation().build();
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BuildValidationError);
    const failures = (caught as BuildValidationError).failures;
    expect(failures.some((f) => f.includes('Unknown provider "antropic"') && f.includes('"anthropic"'))).toBe(true);
  });

  test("lazy validation keeps the typo a warning even under strict", () => {
    const { warnings, errors } = validateBuild(untyped("antropic"), undefined, "unknown", true, true);
    expect(errors.some((e) => UNKNOWN.test(e))).toBe(false);
    expect(warnings.some((w) => UNKNOWN.test(w))).toBe(true);
  });

  test("the nearest match ignores case, and a name near nothing gets no suggestion", () => {
    expect(unknownProviderMessage("OpenAI")).toContain('Did you mean "openai"?');
    expect(unknownProviderMessage("gemni")).toContain('Did you mean "gemini"?');
    const far = unknownProviderMessage("my-inhouse-gateway");
    expect(far).toContain('Unknown provider "my-inhouse-gateway"');
    expect(far).not.toContain("Did you mean");
  });

  test("every known provider name passes, including the declarative-config names and \"custom\"", () => {
    const names = new Set<string>([...LLMProviderType.literals, "test", "custom"]);
    expect([...names].sort()).toEqual([...KNOWN_PROVIDER_NAMES].sort());
    // Every name the declarative config accepts is a known name ("custom" is builder-only).
    const declarative = Schema.is(ProviderNameSchema);
    expect([...names].filter((n) => !declarative(n))).toEqual(["custom"]);
    for (const name of names) {
      expect(unknownProviderMessage(name)).toBeUndefined();
      const { warnings, errors } = validateBuild(untyped(name), undefined, "unknown", true, false);
      expect([...warnings, ...errors].some((m) => UNKNOWN.test(m))).toBe(false);
    }
  });

  test("a replaced LLM service (.withReplayLLM) is not flagged, whatever the provider name", async () => {
    const custom = Layer.succeed(LLMService, LLMService.of(TestLLMService([])));
    const warnings = await captureWarnings(async () => {
      const agent = await ReactiveAgents.create()
        .withProvider(untypedForBuilder("my-inhouse-gateway"))
        .withReplayLLM(custom)
        .withStrictValidation()
        .build();
      await agent.dispose();
    });
    expect(warnings.some((w) => UNKNOWN.test(w))).toBe(false);
  });
});
