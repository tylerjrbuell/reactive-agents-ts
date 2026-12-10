// Run: bun test packages/runtime/tests/build-validation-unknown-provider.test.ts --timeout 15000
//
// A provider name the framework does not know (the typo "antropic", or
// "custom") fails `build()` once, typed: a BuildValidationError failure in
// default, lazy and strict validation alike, with no warning line first. The
// provider layer fails on the name whatever the mode, so no mode can defer it.
// `buildEffect()` keeps the provider layer's own typed UnknownProviderError.
// An agent whose LLM service was replaced with `.withReplayLLM()` is never
// flagged. The known names equal the names the provider layer accepts.
import { describe, test, expect } from "bun:test";
import { Effect, Either, Layer, Schema } from "effect";
import { LLMService, TestLLMService, UnknownProviderError } from "@reactive-agents/llm-provider";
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

/** Run `build`, returning what it rejected with and every warning line printed meanwhile. */
const buildOutcome = async (
  build: () => Promise<{ dispose: () => Promise<void> }>,
): Promise<{ caught: unknown; warnings: string[] }> => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (msg: string) => warnings.push(String(msg));
  let caught: unknown;
  try {
    const agent = await build();
    await agent.dispose();
  } catch (e) {
    caught = e;
  } finally {
    console.warn = origWarn;
  }
  return { caught, warnings };
};

const builderFor = (name: string) => ReactiveAgents.create().withProvider(untypedForBuilder(name));

/** The validation modes: none may defer or soften the unknown-provider failure. */
const MODES = {
  default: (name: string) => builderFor(name),
  lazy: (name: string) => builderFor(name).withLazyValidation(),
  strict: (name: string) => builderFor(name).withStrictValidation(),
  "strict + lazy": (name: string) => builderFor(name).withStrictValidation().withLazyValidation(),
} as const;

describe("an unknown provider name fails the build once, typed", () => {
  test("the message names the value, the valid names, the nearest match and .withProvider(); it never claims a fallback", () => {
    const message = unknownProviderMessage("antropic");
    expect(message).toBe(
      'Unknown provider "antropic". Did you mean "anthropic"? ' +
        "Valid providers: anthropic, openai, ollama, gemini, litellm, groq, xai, ai-sdk, bedrock, bedrock, test. " +
        "The name selects no provider, so the agent cannot be built.\n" +
        '    Fix: pass a valid name to .withProvider(...), e.g. .withProvider("anthropic").',
    );
    expect(message).not.toContain("Ollama");
    for (const name of KNOWN_PROVIDER_NAMES) expect(message).toContain(name);
  });

  test("validateBuild reports it as an error, never a warning, in every strict/lazy combination", () => {
    for (const strict of [false, true]) {
      for (const lazy of [false, true]) {
        const { warnings, errors } = validateBuild(untyped("antropic"), undefined, "unknown", strict, lazy);
        expect(errors.filter((e) => UNKNOWN.test(e))).toEqual([unknownProviderMessage("antropic")!]);
        expect(warnings.some((w) => UNKNOWN.test(w))).toBe(false);
      }
    }
  });

  for (const [mode, make] of Object.entries(MODES)) {
    for (const name of ["antropic", "custom"]) {
      test(`build() rejects "${name}" with BuildValidationError under ${mode} validation, with no warning line`, async () => {
        const { caught, warnings } = await buildOutcome(() => make(name).build());
        expect(caught).toBeInstanceOf(BuildValidationError);
        const error = caught as BuildValidationError;
        expect(error._tag).toBe("BuildValidationError");
        expect(error.failures).toContain(unknownProviderMessage(name)!);
        expect(error.message).toContain(`Unknown provider "${name}"`);
        expect(warnings.some((w) => /provider/i.test(w))).toBe(false);
      });
    }
  }

  test('"custom" is not a provider name: the failure says how to supply an own LLMService', () => {
    expect(KNOWN_PROVIDER_NAMES).not.toContain("custom");
    expect(unknownProviderMessage("custom")).toBe(
      'Unknown provider "custom". ' +
        "Valid providers: anthropic, openai, ollama, gemini, litellm, groq, xai, ai-sdk, bedrock, bedrock, test. " +
        "The name selects no provider, so the agent cannot be built.\n" +
        "    Fix: pass a valid name to .withProvider(...). " +
        "To run on your own LLMService, replace the service with .withReplayLLM(layer); the provider name is then not checked.",
    );
  });

  test("the nearest match ignores case, and a name near nothing gets the own-service fix instead", () => {
    expect(unknownProviderMessage("OpenAI")).toContain('Did you mean "openai"?');
    expect(unknownProviderMessage("gemni")).toContain('Did you mean "gemini"?');
    const far = unknownProviderMessage("my-inhouse-gateway");
    expect(far).toContain('Unknown provider "my-inhouse-gateway"');
    expect(far).not.toContain("Did you mean");
    expect(far).toContain(".withReplayLLM(layer)");
  });

  test("buildEffect() keeps the provider layer's typed UnknownProviderError, whose validProviders are the known names", async () => {
    for (const name of ["antropic", "custom"]) {
      const result = await Effect.runPromise(Effect.either(builderFor(name).buildEffect()));
      expect(Either.isLeft(result)).toBe(true);
      const error = Either.isLeft(result) ? result.left : undefined;
      expect(error).toBeInstanceOf(UnknownProviderError);
      const typed = error as UnknownProviderError;
      expect(typed.provider).toBe(name);
      // One source of truth: the build check and the provider layer accept the same names.
      expect([...typed.validProviders]).toEqual([...KNOWN_PROVIDER_NAMES]);
    }
  });

  test("every valid provider name passes, and they are exactly the declarative-config names", () => {
    const declarative = Schema.is(ProviderNameSchema);
    for (const name of KNOWN_PROVIDER_NAMES) {
      expect(declarative(name)).toBe(true);
      expect(unknownProviderMessage(name)).toBeUndefined();
      const { warnings, errors } = validateBuild(untyped(name), undefined, "unknown", true, false);
      expect([...warnings, ...errors].some((m) => UNKNOWN.test(m))).toBe(false);
    }
    expect(declarative("custom")).toBe(false);
  });

  test("a replaced LLM service (.withReplayLLM) builds, whatever the provider name or mode", async () => {
    const replaced = Layer.succeed(LLMService, LLMService.of(TestLLMService([])));
    for (const make of Object.values(MODES)) {
      for (const name of ["my-inhouse-gateway", "custom"]) {
        const { caught, warnings } = await buildOutcome(() => make(name).withReplayLLM(replaced).build());
        expect(caught).toBeUndefined();
        expect(warnings.some((w) => UNKNOWN.test(w))).toBe(false);
      }
    }
  });

  test(".withLayers() does not replace the LLM service, so the name is still checked", async () => {
    const extra = Layer.succeed(LLMService, LLMService.of(TestLLMService([])));
    const { caught } = await buildOutcome(() => builderFor("custom").withLayers(extra).build());
    expect(caught).toBeInstanceOf(BuildValidationError);
  });
});
