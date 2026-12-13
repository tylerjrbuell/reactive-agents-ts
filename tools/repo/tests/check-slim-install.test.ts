// Run: bun run repo test tools/repo/tests/check-slim-install.test.ts
import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkSlimInstall,
  PROVIDER_SDK_PACKAGES,
  OTEL_OBSERVABILITY_PACKAGES,
} from "../../../scripts/check-slim-install.js";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

const writeJson = (path: string, value: unknown): void => {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
};

describe("check-slim-install gate", () => {
  it("passes cleanly on the current repository", () => {
    const gaps = checkSlimInstall(REPO_ROOT);
    expect(gaps).toEqual([]);
  }, 15000);

  it("flags provider SDKs placed in dependencies or optionalDependencies of llm-provider", () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-slim-gate-"));
    try {
      writeJson(join(dir, "packages/llm-provider/package.json"), {
        name: "@reactive-agents/llm-provider",
        dependencies: { "@google/genai": "^1.0.0" },
        optionalDependencies: { openai: "^7.71.0" },
        peerDependencies: {},
        peerDependenciesMeta: {},
        devDependencies: {},
      });
      writeJson(join(dir, "packages/observability/package.json"), {
        name: "@reactive-agents/observability",
        dependencies: {},
        peerDependencies: Object.fromEntries(OTEL_OBSERVABILITY_PACKAGES.map((p) => [p, "^1.0.0"])),
        peerDependenciesMeta: Object.fromEntries(OTEL_OBSERVABILITY_PACKAGES.map((p) => [p, { optional: true }])),
        devDependencies: Object.fromEntries(OTEL_OBSERVABILITY_PACKAGES.map((p) => [p, "^1.0.0"])),
      });
      writeJson(join(dir, "packages/runtime/package.json"), {
        name: "@reactive-agents/runtime",
        dependencies: {},
        peerDependencies: { "@reactive-agents/observe": "0.20.1" },
        peerDependenciesMeta: { "@reactive-agents/observe": { optional: true } },
        devDependencies: { "@reactive-agents/observe": "0.20.1" },
      });
      writeJson(join(dir, "packages/reactive-agents/package.json"), {
        name: "reactive-agents",
        dependencies: {},
        peerDependencies: { "@reactive-agents/observe": "0.20.1" },
        peerDependenciesMeta: { "@reactive-agents/observe": { optional: true } },
        devDependencies: { "@reactive-agents/observe": "0.20.1" },
      });

      const gaps = checkSlimInstall(dir);
      expect(gaps.some((g) => g.includes("@google/genai") && g.includes("dependencies"))).toBe(true);
      expect(gaps.some((g) => g.includes("openai") && g.includes("optionalDependencies"))).toBe(true);
      for (const sdk of PROVIDER_SDK_PACKAGES) {
        expect(gaps.some((g) => g.includes(sdk))).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("flags static value imports of optional peers in llm-provider or observability src", () => {
    const dir = mkdtempSync(join(tmpdir(), "ra-slim-static-"));
    try {
      writeJson(join(dir, "packages/llm-provider/package.json"), {
        name: "@reactive-agents/llm-provider",
        dependencies: {},
        peerDependencies: Object.fromEntries(PROVIDER_SDK_PACKAGES.map((p) => [p, "^1.0.0"])),
        peerDependenciesMeta: Object.fromEntries(PROVIDER_SDK_PACKAGES.map((p) => [p, { optional: true }])),
        devDependencies: Object.fromEntries(PROVIDER_SDK_PACKAGES.map((p) => [p, "^1.0.0"])),
      });
      writeJson(join(dir, "packages/observability/package.json"), {
        name: "@reactive-agents/observability",
        dependencies: {},
        peerDependencies: Object.fromEntries(OTEL_OBSERVABILITY_PACKAGES.map((p) => [p, "^1.0.0"])),
        peerDependenciesMeta: Object.fromEntries(OTEL_OBSERVABILITY_PACKAGES.map((p) => [p, { optional: true }])),
        devDependencies: Object.fromEntries(OTEL_OBSERVABILITY_PACKAGES.map((p) => [p, "^1.0.0"])),
      });
      writeJson(join(dir, "packages/runtime/package.json"), {
        name: "@reactive-agents/runtime",
        dependencies: {},
        peerDependencies: { "@reactive-agents/observe": "0.20.1" },
        peerDependenciesMeta: { "@reactive-agents/observe": { optional: true } },
        devDependencies: { "@reactive-agents/observe": "0.20.1" },
      });
      writeJson(join(dir, "packages/reactive-agents/package.json"), {
        name: "reactive-agents",
        dependencies: {},
        peerDependencies: { "@reactive-agents/observe": "0.20.1" },
        peerDependenciesMeta: { "@reactive-agents/observe": { optional: true } },
        devDependencies: { "@reactive-agents/observe": "0.20.1" },
      });

      mkdirSync(join(dir, "packages/llm-provider/src"), { recursive: true });
      writeFileSync(
        join(dir, "packages/llm-provider/src/bad.ts"),
        `import { GoogleGenAI } from "@google/genai";\nexport const x = GoogleGenAI;\n`,
      );
      mkdirSync(join(dir, "packages/observability/src"), { recursive: true });
      writeFileSync(
        join(dir, "packages/observability/src/bad.ts"),
        `import * as otel from "@opentelemetry/api";\nexport const y = otel;\n`,
      );

      const gaps = checkSlimInstall(dir);
      expect(gaps.some((g) => g.includes("packages/llm-provider/src/bad.ts"))).toBe(true);
      expect(gaps.some((g) => g.includes("packages/observability/src/bad.ts"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});
