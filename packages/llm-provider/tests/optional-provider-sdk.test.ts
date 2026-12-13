// Run: bun run repo test packages/llm-provider/tests/optional-provider-sdk.test.ts
import { describe, it, expect, afterEach } from "bun:test";
import { Effect, Layer } from "effect";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  isMissingSdkError,
  missingSdkMessage,
  loadProviderSdk,
  importProviderSdk,
  _setSdkLoaderOverrideForTesting,
} from "../src/providers/load-sdk.js";
import { AnthropicProviderLive } from "../src/providers/anthropic.js";
import { OpenAIProviderLive, GroqProviderLive, XAIProviderLive } from "../src/providers/openai.js";
import { GeminiProviderLive } from "../src/providers/gemini.js";
import { LocalProviderLive } from "../src/providers/local.js";
import { LLMService } from "../src/llm-service.js";
import { LLMConfig, readLLMConfigFromEnv } from "../src/llm-config.js";
import type { LLMProvider } from "../src/types.js";

const makeMissingError = (pkgName: string, style: "node" | "bun" = "node"): Error => {
  if (style === "node") {
    const err = new Error(`Cannot find package '${pkgName}' imported from /app/node_modules/@reactive-agents/llm-provider/dist/index.js`);
    (err as Error & { code?: string }).code = "ERR_MODULE_NOT_FOUND";
    return err;
  }
  return new Error(`Cannot find module "${pkgName}" from "/app/index.ts"`);
};

const makeConfigLayer = (overrides: Partial<ReturnType<typeof readLLMConfigFromEnv>> = {}) =>
  Layer.sync(LLMConfig, () =>
    LLMConfig.of({
      ...readLLMConfigFromEnv(),
      anthropicApiKey: "test-key",
      openaiApiKey: "test-key",
      googleApiKey: "test-key",
      groqApiKey: "test-key",
      xaiApiKey: "test-key",
      ...overrides,
    }),
  );

describe("optional provider SDK peer dependencies", () => {
  afterEach(() => {
    _setSdkLoaderOverrideForTesting(null);
  });

  describe("loadProviderSdk", () => {
    const cases: ReadonlyArray<{ readonly pkg: string; readonly provider: LLMProvider }> = [
      { pkg: "@anthropic-ai/sdk", provider: "anthropic" },
      { pkg: "openai", provider: "openai" },
      { pkg: "openai", provider: "groq" },
      { pkg: "openai", provider: "xai" },
      { pkg: "@google/genai", provider: "gemini" },
      { pkg: "ollama", provider: "ollama" },
    ];

    for (const { pkg, provider } of cases) {
      it(`fails with actionable LLMError when ${pkg} is missing for "${provider}" (Node ERR_MODULE_NOT_FOUND)`, async () => {
        const err = await loadProviderSdk(pkg, provider, () =>
          Promise.reject(makeMissingError(pkg, "node")),
        ).pipe(Effect.flip, Effect.runPromise);

        expect(err._tag).toBe("LLMError");
        expect(err.provider).toBe(provider);
        expect(err.retryable).toBe(false);
        expect(err.message).toContain(`Install ${pkg} to use the "${provider}" provider`);
        expect(err.message).toContain(`bun add ${pkg}`);
        expect(err.message).toContain(`npm install ${pkg}`);
      }, 15000);

      it(`fails with actionable LLMError when ${pkg} is missing for "${provider}" (Bun module error)`, async () => {
        const err = await loadProviderSdk(pkg, provider, () =>
          Promise.reject(makeMissingError(pkg, "bun")),
        ).pipe(Effect.flip, Effect.runPromise);

        expect(err._tag).toBe("LLMError");
        expect(err.provider).toBe(provider);
        expect(err.retryable).toBe(false);
        expect(err.message).toBe(missingSdkMessage(pkg, provider));
      }, 15000);

      it(`resolves cleanly when ${pkg} is installed for "${provider}"`, async () => {
        const fakeMod = { ok: true, pkg };
        const loaded = await loadProviderSdk(pkg, provider, () => Promise.resolve(fakeMod)).pipe(
          Effect.runPromise,
        );
        expect(loaded).toEqual(fakeMod);
      }, 15000);
    }

    it("does not misclassify non-missing SDK load failures as missing package errors", async () => {
      const err = await loadProviderSdk("openai", "openai", () =>
        Promise.reject(new SyntaxError("Unexpected token export")),
      ).pipe(Effect.flip, Effect.runPromise);

      expect(err._tag).toBe("LLMError");
      expect(err.retryable).toBe(false);
      expect(err.message).not.toContain("Install openai");
      expect(err.message).toContain("Unexpected token export");
    }, 15000);

    it("detects module-not-found shapes across runtimes", () => {
      expect(isMissingSdkError(makeMissingError("@google/genai", "node"), "@google/genai")).toBe(true);
      expect(isMissingSdkError(makeMissingError("ollama", "bun"), "ollama")).toBe(true);
      expect(isMissingSdkError(new Error("ECONNREFUSED"), "ollama")).toBe(false);
    }, 15000);

    it("importProviderSdk rejects with tagged LLMError when package is absent", async () => {
      let caught: unknown;
      try {
        await importProviderSdk("@google/genai", "gemini", () =>
          Promise.reject(makeMissingError("@google/genai", "node")),
        );
      } catch (e) {
        caught = e;
      }
      expect((caught as { _tag?: string })?._tag).toBe("LLMError");
      expect((caught as { message?: string })?.message).toContain('Install @google/genai to use the "gemini" provider');
    }, 15000);
  });

  describe("provider layers surface typed LLMError (not defects) when SDK peer is missing", () => {
    const providerCases = [
      {
        name: "anthropic",
        pkg: "@anthropic-ai/sdk",
        layer: AnthropicProviderLive,
      },
      {
        name: "openai",
        pkg: "openai",
        layer: OpenAIProviderLive,
      },
      {
        name: "groq",
        pkg: "openai",
        layer: GroqProviderLive,
      },
      {
        name: "xai",
        pkg: "openai",
        layer: XAIProviderLive,
      },
      {
        name: "gemini",
        pkg: "@google/genai",
        layer: GeminiProviderLive,
      },
      {
        name: "ollama",
        pkg: "ollama",
        layer: LocalProviderLive,
      },
    ] as const;

    for (const { name, pkg, layer } of providerCases) {
      it(`${name} provider complete() fails via Effect.flip with actionable install message when ${pkg} is absent`, async () => {
        _setSdkLoaderOverrideForTesting((pkgName) =>
          Promise.reject(makeMissingError(pkgName, "node")),
        );

        const err = await Effect.gen(function* () {
          const llm = yield* LLMService;
          return yield* llm.complete({
            messages: [{ role: "user", content: "hello" }],
          });
        }).pipe(
          Effect.provide(layer.pipe(Layer.provide(makeConfigLayer()))),
          Effect.flip,
          Effect.runPromise,
        );

        expect(err._tag).toBe("LLMError");
        expect(err.provider).toBe(name);
        expect(err.retryable).toBe(false);
        expect(err.message).toContain(`Install ${pkg} to use the "${name}" provider`);
      }, 15000);
    }

    it("resolves installed provider SDKs cleanly when present in workspace", async () => {
      for (const pkg of ["@anthropic-ai/sdk", "openai", "@google/genai", "ollama"]) {
        const mod = await loadProviderSdk(pkg, "openai", () => import(pkg)).pipe(Effect.runPromise);
        expect(mod).toBeDefined();
      }
    }, 15000);
  });

  describe("packages/llm-provider/package.json manifest contract", () => {
    it("declares provider SDKs as optional peerDependencies and devDependencies, never dependencies or optionalDependencies", () => {
      const pkgPath = resolve(import.meta.dir, "../package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        dependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        peerDependenciesMeta?: Record<string, { optional?: boolean }>;
        devDependencies?: Record<string, string>;
      };

      const sdks = ["@anthropic-ai/sdk", "openai", "@google/genai", "ollama"];
      for (const sdk of sdks) {
        expect(pkg.dependencies?.[sdk]).toBeUndefined();
        expect(pkg.optionalDependencies?.[sdk]).toBeUndefined();
        expect(pkg.peerDependencies?.[sdk]).toBeDefined();
        expect(pkg.peerDependenciesMeta?.[sdk]?.optional).toBe(true);
        expect(pkg.devDependencies?.[sdk]).toBeDefined();
      }
    }, 15000);
  });
});
