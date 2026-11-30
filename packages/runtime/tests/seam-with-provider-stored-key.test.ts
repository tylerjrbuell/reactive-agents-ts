// Run: bun test packages/runtime/tests/seam-with-provider-stored-key.test.ts --timeout 20000
//
// `.withProvider(p, { useStoredKey: true })` (builder/withers/identity-surface.ts):
// the explicit opt-in to the per-user key store. Pins: default off (the store
// is never read), env wins over the store, explicit `apiKey` wins over both,
// the stored key reaches the provider config, and it never lands in
// `toConfig()` output or a builder notice.
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Either } from "effect";
import { openProviderKeyStore, PROVIDER_KEYS_DIR_ENV, PROVIDER_KEYS_FILE } from "@reactive-agents/llm-provider";
import { ReactiveAgents } from "../src/index.js";
import { asBuilderState } from "../src/builder/withers/_state.js";
import type { ReactiveAgentBuilder } from "../src/builder.js";

const STORED_KEY = "sk-ant-stored-0123456789abcdefWXYZ";
const ENV_NAME = "ANTHROPIC_API_KEY";

let dir = "";
let savedDir: string | undefined;
let savedEnvKey: string | undefined;

const providerConfigOf = (builder: ReactiveAgentBuilder) => asBuilderState(builder)._providerConfig;

/** Captures builder notices (they print through console.warn). */
function captureNotices(): { notices: string[]; restore: () => void } {
  const notices: string[] = [];
  const spy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    notices.push(args.map(String).join(" "));
  });
  return { notices, restore: () => spy.mockRestore() };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ra-stored-key-"));
  savedDir = process.env[PROVIDER_KEYS_DIR_ENV];
  savedEnvKey = process.env[ENV_NAME];
  process.env[PROVIDER_KEYS_DIR_ENV] = dir;
  // bun auto-loads the repo .env; every test starts with no env key.
  delete process.env[ENV_NAME];
});

afterEach(() => {
  if (savedDir === undefined) delete process.env[PROVIDER_KEYS_DIR_ENV];
  else process.env[PROVIDER_KEYS_DIR_ENV] = savedDir;
  if (savedEnvKey === undefined) delete process.env[ENV_NAME];
  else process.env[ENV_NAME] = savedEnvKey;
  rmSync(dir, { recursive: true, force: true });
});

const storeKey = (): void => {
  const saved = openProviderKeyStore({ dir }).set("anthropic", STORED_KEY);
  expect(Either.isRight(saved)).toBe(true);
};

/** A store whose keys file is corrupt: any read of it is a `store-error` notice. */
const corruptStore = (): void => {
  writeFileSync(join(dir, PROVIDER_KEYS_FILE), "{ not json", { mode: 0o600 });
};

describe(".withProvider(p, { useStoredKey })", () => {
  it("RED-ON-CUT: opted in with no env key, the stored key becomes the provider apiKey", () => {
    storeKey();
    const config = providerConfigOf(ReactiveAgents.create().withProvider("anthropic", { useStoredKey: true }));
    expect(config?.apiKey).toBe(STORED_KEY);
    expect(config && "useStoredKey" in config).toBe(false);
  });

  it("RED-ON-CUT: default off, the store is never read", () => {
    storeKey();
    expect(providerConfigOf(ReactiveAgents.create().withProvider("anthropic"))?.apiKey).toBeUndefined();
    expect(providerConfigOf(ReactiveAgents.create().withProvider("anthropic", {}))?.apiKey).toBeUndefined();

    // A corrupt store prints a notice when read; not opted in, nothing reads it.
    corruptStore();
    const capture = captureNotices();
    try {
      ReactiveAgents.create().withProvider("anthropic", { baseUrl: "https://example.test" });
    } finally {
      capture.restore();
    }
    expect(capture.notices).toEqual([]);
  });

  it("RED-ON-CUT: an env key wins and the store is not read", () => {
    storeKey();
    process.env[ENV_NAME] = "env-key-value";
    expect(providerConfigOf(ReactiveAgents.create().withProvider("anthropic", { useStoredKey: true }))?.apiKey).toBeUndefined();

    corruptStore();
    const capture = captureNotices();
    try {
      ReactiveAgents.create().withProvider("anthropic", { useStoredKey: true });
    } finally {
      capture.restore();
    }
    expect(capture.notices).toEqual([]);
  });

  it("an explicit apiKey wins over the store", () => {
    storeKey();
    const config = providerConfigOf(
      ReactiveAgents.create().withProvider("anthropic", { apiKey: "explicit-key", useStoredKey: true }),
    );
    expect(config?.apiKey).toBe("explicit-key");
  });

  it("an unreadable store prints one notice naming the reason, never a key", () => {
    corruptStore();
    const capture = captureNotices();
    let apiKey: string | undefined;
    try {
      apiKey = providerConfigOf(ReactiveAgents.create().withProvider("anthropic", { useStoredKey: true }))?.apiKey;
    } finally {
      capture.restore();
    }
    expect(apiKey).toBeUndefined();
    expect(capture.notices).toHaveLength(1);
    expect(capture.notices[0]).toContain("store-error");
  });

  it("the stored key never appears in toConfig() output", () => {
    storeKey();
    const builder = ReactiveAgents.create().withName("stored-key-agent").withProvider("anthropic", { useStoredKey: true });
    expect(JSON.stringify(builder.toConfig())).not.toContain(STORED_KEY);
  });
});
