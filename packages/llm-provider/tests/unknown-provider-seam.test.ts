// Unknown provider names fail at the provider-selection boundary. Before this
// pin, a typo such as "anthroipc" fell through to the local (Ollama) provider:
// a silent wrong-target run. Both factories now build a layer that fails with
// a typed UnknownProviderError naming the bad value and the valid names; every
// known name still resolves to its own provider. Layer build and
// getModelConfig() make no network call.
import { describe, it, expect } from "bun:test";
import { Effect, Either } from "effect";
import { LLMService } from "../src/llm-service.js";
import { LLMConfig, readLLMConfigFromEnv } from "../src/llm-config.js";
import { UnknownProviderError } from "../src/errors.js";
import {
  createLLMProviderLayer,
  createLLMProviderLayerWithConfig,
} from "../src/runtime.js";
import { LLM_PROVIDER_LAYER_NAMES } from "../src/provider-layer-select.js";

type FactoryName = Parameters<typeof createLLMProviderLayer>[0];
type ConfigFactoryName = Parameters<typeof createLLMProviderLayerWithConfig>[1];

const reportedProvider = Effect.gen(function* () {
  const llm = yield* LLMService;
  const cfg = yield* llm.getModelConfig();
  return cfg.provider;
});

const configService = () =>
  LLMConfig.of({ ...readLLMConfigFromEnv(), providerConfig: { apiKey: "sk-test-not-used" } });

describe("unknown provider name fails with a typed error (no fallthrough to local)", () => {
  it("createLLMProviderLayer: unknown name yields UnknownProviderError with the bad value and the valid names", async () => {
    const result = await Effect.runPromise(
      Effect.either(
        reportedProvider.pipe(
          Effect.provide(
            createLLMProviderLayer("anthroipc" as FactoryName, undefined, undefined, {
              apiKey: "sk-test-not-used",
            }),
          ),
        ),
      ),
    );
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isRight(result)) return;
    const err = result.left;
    expect(err).toBeInstanceOf(UnknownProviderError);
    if (err._tag !== "UnknownProviderError") return;
    expect(err.provider).toBe("anthroipc");
    expect([...err.validProviders]).toEqual([...LLM_PROVIDER_LAYER_NAMES, "test"]);
    expect(err.message).toContain("anthroipc");
    expect(err.message).toContain("anthropic");
    expect(err.message).toContain("ollama");
  });

  it("createLLMProviderLayerWithConfig: unknown name yields UnknownProviderError (test is not a valid name here)", async () => {
    const result = await Effect.runPromise(
      Effect.either(
        reportedProvider.pipe(
          Effect.provide(
            createLLMProviderLayerWithConfig(configService(), "olama" as ConfigFactoryName),
          ),
        ),
      ),
    );
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isRight(result)) return;
    const err = result.left;
    expect(err).toBeInstanceOf(UnknownProviderError);
    if (err._tag !== "UnknownProviderError") return;
    expect(err.provider).toBe("olama");
    expect([...err.validProviders]).toEqual([...LLM_PROVIDER_LAYER_NAMES]);
  });

  it("the public LLM_PROVIDER_NAMES export equals the validProviders createLLMProviderLayer's error carries", async () => {
    const pub = await import("../src/index.js");
    const result = await Effect.runPromise(
      Effect.either(
        reportedProvider.pipe(
          Effect.provide(createLLMProviderLayer("custom" as FactoryName)),
        ),
      ),
    );
    expect(Either.isLeft(result)).toBe(true);
    if (Either.isRight(result)) return;
    const err = result.left;
    if (err._tag !== "UnknownProviderError") throw err;
    expect([...pub.LLM_PROVIDER_NAMES]).toEqual([...err.validProviders]);
    expect([...pub.LLM_PROVIDER_LAYER_NAMES]).toEqual([...LLM_PROVIDER_LAYER_NAMES]);
    expect(pub.LLM_PROVIDER_NAMES).toContain("test");
    expect(pub.LLM_PROVIDER_NAMES).not.toContain("custom");
  });

  it("an inherited object key (e.g. \"toString\") is not a provider", async () => {
    const result = await Effect.runPromise(
      Effect.either(
        reportedProvider.pipe(
          Effect.provide(createLLMProviderLayer("toString" as FactoryName)),
        ),
      ),
    );
    expect(Either.isLeft(result)).toBe(true);
  });

  for (const name of LLM_PROVIDER_LAYER_NAMES) {
    it(`createLLMProviderLayerWithConfig("${name}") still resolves to provider "${name}"`, async () => {
      const provider = await Effect.runPromise(
        reportedProvider.pipe(
          Effect.provide(createLLMProviderLayerWithConfig(configService(), name)),
        ),
      );
      expect(provider).toBe(name);
    }, 15000);
  }
});
