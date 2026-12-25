import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import {
  DEFAULT_TIMEOUT_MS,
  JudgmentService,
  defaultAnswerTimeoutMs,
  makeJevBackend,
  makeJudgmentServiceLive,
  makeOllamaBackend,
} from "../src/index.js";

describe("JudgmentService.backend", () => {
  it("names the backend so consumers can record which judge answered", async () => {
    const layer = makeJudgmentServiceLive({ name: "scripted-backend", evaluate: () => Effect.succeed({}) });
    const name = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* JudgmentService;
        return svc.backend;
      }).pipe(Effect.provide(layer)),
    );
    expect(name).toBe("scripted-backend");
  });
});

describe("defaultAnswerTimeoutMs", () => {
  it.each([
    ["ollama", 10_000],
    ["jev", 3_000],
    ["llm", 3_000],
  ])("gives %s its own default", (backend, expected) => {
    expect(defaultAnswerTimeoutMs(backend)).toBe(expected);
  });

  it("knows the names the built backends report", () => {
    const fetch = () => Promise.reject(new Error("no request expected"));
    const ollama = makeOllamaBackend({ baseUrl: "http://127.0.0.1:9" });
    const jev = makeJevBackend({ apiKey: "test-key", fetch });

    expect(defaultAnswerTimeoutMs(ollama.name)).toBe(10_000);
    expect(jev.name).toBe("jev");
  });

  it.each([["scripted-backend"], [""], ["toString"], ["constructor"], ["__proto__"], [undefined]])(
    "falls back to DEFAULT_TIMEOUT_MS for %p",
    (backend) => {
      expect(DEFAULT_TIMEOUT_MS).toBe(3_000);
      expect(defaultAnswerTimeoutMs(backend)).toBe(DEFAULT_TIMEOUT_MS);
    },
  );
});
