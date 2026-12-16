// `rax keys` and the stored-key path of `rax run` / `rax serve` / `rax playground`.
// Every store lives in a temp REACTIVE_AGENTS_KEYS_DIR passed explicitly (or as the
// child's env), so no test reads or writes the real ~/.reactive-agents/keys. No
// test makes a network call: the stored key is asserted on the builder.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openProviderKeyStore } from "@reactive-agents/llm-provider";
import { ReactiveAgents, type ProviderName } from "@reactive-agents/runtime";
import { runKeys, type KeysIO } from "../src/commands/keys.js";
import {
  missingProviderKeyError,
  resolveCliProviderKey,
  storedKeyNotice,
  withStoredProviderKey,
} from "../src/provider-keys.js";

const CLI_ENTRY = resolve(import.meta.dir, "../src/index.ts");
const KEY = "sk-ant-test-0123456789-SECRETTAIL";
const OTHER_KEY = "sk-openai-test-9876543210-OTHERTAIL";

let scratch = "";
let dirCount = 0;

// The key store fsyncs every write (lock, secret key, temp file, directory), which is
// correct for ~/.reactive-agents/keys and is covered by the llm-provider store tests.
// Here it only made each seeding `set` depend on disk latency: on a loaded CI runner one
// fsync stalled past the 5 s test timeout (run 49724892873). A RAM-backed scratch dir
// (tmpfs) keeps these tests off the disk, with no timeout change and no weaker assertion.
const RAM_BACKED_TMP = "/dev/shm";

beforeAll(() => {
  const base = process.platform === "linux" && existsSync(RAM_BACKED_TMP) ? RAM_BACKED_TMP : tmpdir();
  scratch = mkdtempSync(join(base, "rax-keys-"));
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A fresh, empty store directory and the env that points at it (no provider keys). */
function freshEnv(extra: Record<string, string> = {}): Record<string, string> {
  dirCount += 1;
  return { REACTIVE_AGENTS_KEYS_DIR: join(scratch, `store-${dirCount}`), ...extra };
}

/** In-memory IO for `runKeys`; `secret` is what the hidden prompt / stdin yields. */
function memoryIO(env: Record<string, string>, secret = ""): KeysIO & { readonly lines: () => string } {
  const out: string[] = [];
  return {
    env,
    readSecret: () => Promise.resolve(secret),
    out: (line) => out.push(line),
    err: (line) => out.push(line),
    lines: () => out.join("\n"),
  };
}

describe("resolveCliProviderKey: env > stored", () => {
  it("a stored key resolves when the env has none", () => {
    const env = freshEnv();
    openProviderKeyStore({ env }).set("anthropic", KEY);
    const r = resolveCliProviderKey("anthropic", { env });
    expect(r?.source).toBe("stored");
    expect(r?.apiKey).toBe(KEY);
    // The resolution never prints its key.
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(storedKeyNotice("anthropic", r)).not.toContain(KEY);
  });

  it("the env key wins and the resolution carries no key", () => {
    const env = freshEnv({ ANTHROPIC_API_KEY: "sk-from-env-000000000000" });
    openProviderKeyStore({ env }).set("anthropic", KEY);
    const r = resolveCliProviderKey("anthropic", { env });
    expect(r?.source).toBe("env");
    expect(r?.apiKey).toBeUndefined();
    expect(storedKeyNotice("anthropic", r)).toBeUndefined();
  });

  it("the test provider has no key to resolve", () => {
    expect(resolveCliProviderKey("test", { env: freshEnv() })).toBeUndefined();
  });
});

describe("withStoredProviderKey", () => {
  const recorder = () => {
    const calls: Array<{ provider: ProviderName; config?: { apiKey?: string } }> = [];
    const builder = {
      withProvider(provider: ProviderName, config?: { apiKey?: string }) {
        calls.push({ provider, config });
        return builder;
      },
    };
    return { builder, calls };
  };

  it("hands a stored key to the builder", () => {
    const env = freshEnv();
    openProviderKeyStore({ env }).set("openai", OTHER_KEY);
    const { builder, calls } = recorder();
    withStoredProviderKey(builder, "openai", resolveCliProviderKey("openai", { env }));
    expect(calls).toEqual([{ provider: "openai", config: { apiKey: OTHER_KEY } }]);
  });

  it("leaves the builder alone for an env key or no key", () => {
    const { builder, calls } = recorder();
    const envKeyed = freshEnv({ OPENAI_API_KEY: "sk-from-env-000000000000" });
    withStoredProviderKey(builder, "openai", resolveCliProviderKey("openai", { env: envKeyed }));
    withStoredProviderKey(builder, "openai", resolveCliProviderKey("openai", { env: freshEnv() }));
    withStoredProviderKey(builder, "test", undefined);
    expect(calls).toEqual([]);
  });

  it("a real builder with the stored key passes strict key validation without the env key", async () => {
    const env = freshEnv();
    openProviderKeyStore({ env }).set("anthropic", KEY);
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const strict = () => ReactiveAgents.create().withName("k").withProvider("anthropic").withStrictValidation();
      // Without the stored key, strict validation refuses the build ...
      await expect(strict().build()).rejects.toThrow("ANTHROPIC_API_KEY");
      // ... with it, the build succeeds (no network call: build does not run the model).
      const agent = await withStoredProviderKey(strict(), "anthropic", resolveCliProviderKey("anthropic", { env })).build();
      await agent.dispose();
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  }, 30_000);
});

describe("missingProviderKeyError", () => {
  it("names both the env variable and rax keys set", () => {
    const e = missingProviderKeyError("anthropic", resolveCliProviderKey("anthropic", { env: freshEnv() }));
    expect(e?.message).toContain("ANTHROPIC_API_KEY");
    expect(e?.detail).toContain("export ANTHROPIC_API_KEY=<your-key>");
    expect(e?.detail).toContain("rax keys set anthropic");
    // A keyless newcomer learns both ways to run without a key.
    expect(e?.detail).toContain("--provider test");
    expect(e?.detail).toContain("--provider ollama");
  });

  it("is undefined when a key is stored, and for keyless providers", () => {
    const env = freshEnv();
    openProviderKeyStore({ env }).set("gemini", KEY);
    expect(missingProviderKeyError("gemini", resolveCliProviderKey("gemini", { env }))).toBeUndefined();
    expect(missingProviderKeyError("test", undefined)).toBeUndefined();
    expect(missingProviderKeyError("ollama", resolveCliProviderKey("ollama", { env: freshEnv() }))).toBeUndefined();
  });
});

describe("rax keys (in process)", () => {
  it("set saves the key and prints only its mask; list shows the mask and where the key comes from", async () => {
    const env = freshEnv();
    const set = memoryIO(env, KEY);
    expect(await runKeys(["set", "anthropic"], set)).toBe(0);
    expect(set.lines()).toContain("••••TAIL");
    expect(set.lines()).not.toContain(KEY);

    const list = memoryIO(env);
    expect(await runKeys(["list"], list)).toBe(0);
    expect(list.lines()).toMatch(/anthropic\s+••••TAIL\s+saved key/);
    expect(list.lines()).toMatch(/openai\s+-\s+none/);
    expect(list.lines()).not.toContain(KEY);
  });

  it("list reports the env variable as in use when it is set", async () => {
    const env = freshEnv({ OPENAI_API_KEY: OTHER_KEY });
    openProviderKeyStore({ env }).set("openai", KEY);
    const list = memoryIO(env);
    expect(await runKeys(["list"], list)).toBe(0);
    expect(list.lines()).toMatch(/openai\s+••••TAIL\s+env OPENAI_API_KEY/);
    expect(list.lines()).not.toContain(KEY);
    expect(list.lines()).not.toContain(OTHER_KEY);
  });

  it("refuses the key as an argument (exit 2) and saves nothing", async () => {
    const env = freshEnv();
    const io = memoryIO(env, KEY);
    expect(await runKeys(["set", "anthropic", KEY], io)).toBe(2);
    expect(io.lines()).toContain("does not take the key as an argument");
    expect(io.lines()).not.toContain(KEY);
    const status = openProviderKeyStore({ env }).status("anthropic");
    expect(status._tag === "Right" && status.right.stored).toBeNull();
  });

  it("usage errors exit 2: unknown provider, empty key, unknown subcommand, no subcommand", async () => {
    const env = freshEnv();
    expect(await runKeys(["set", "antropic"], memoryIO(env, KEY))).toBe(2);
    expect(await runKeys(["set", "anthropic"], memoryIO(env, ""))).toBe(2);
    expect(await runKeys(["rotate"], memoryIO(env))).toBe(2);
    expect(await runKeys([], memoryIO(env))).toBe(2);
    expect(await runKeys(["--help"], memoryIO(env))).toBe(0);
  });

  it("remove deletes the saved key; removing again is a no-op", async () => {
    const env = freshEnv();
    openProviderKeyStore({ env }).set("groq", KEY);
    const first = memoryIO(env);
    expect(await runKeys(["remove", "groq"], first)).toBe(0);
    expect(first.lines()).toContain("Removed the saved groq key");
    expect(resolveCliProviderKey("groq", { env })?.source).toBe("none");
    const again = memoryIO(env);
    expect(await runKeys(["remove", "groq"], again)).toBe(0);
    expect(again.lines()).toContain("nothing to remove");
  });
});

describe("rax keys / rax run (child process)", () => {
  // Minimal env: no provider keys, a temp HOME and key store. cwd is the scratch
  // dir so Bun does not load the repo's .env.
  const rax = (args: readonly string[], env: Record<string, string>, input?: string) => {
    const r = Bun.spawnSync([process.execPath, CLI_ENTRY, ...args], {
      cwd: scratch,
      stdin: input === undefined ? "ignore" : Buffer.from(input),
      env: { PATH: process.env.PATH ?? "", HOME: scratch, NO_COLOR: "1", ...env },
      timeout: 30_000,
    });
    return { status: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };

  it("set reads the key from piped stdin; nothing the CLI prints contains it", () => {
    const env = freshEnv();
    const set = rax(["keys", "set", "anthropic"], env, `${KEY}\n`);
    expect(set.status).toBe(0);
    const list = rax(["keys", "list"], env);
    expect(list.status).toBe(0);
    expect(list.stdout).toMatch(/anthropic\s+••••TAIL/);
    for (const r of [set, list]) expect(`${r.stdout}${r.stderr}`).not.toContain(KEY);
    expect(resolveCliProviderKey("anthropic", { env })?.apiKey).toBe(KEY);
  }, 60_000);

  it("rax run with no env key and no stored key exits 2 naming export and rax keys set", () => {
    const r = rax(["run", "hello", "--provider", "anthropic"], freshEnv());
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("export ANTHROPIC_API_KEY=<your-key>");
    expect(r.stderr).toContain("rax keys set anthropic");
  }, 60_000);
});
