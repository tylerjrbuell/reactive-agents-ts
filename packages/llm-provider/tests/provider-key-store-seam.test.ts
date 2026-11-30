// Run: bun test packages/llm-provider/tests/provider-key-store-seam.test.ts --timeout 15000
//
// Seam pins for the per-user provider key store (src/provider-key-store.ts) and the
// resolver (src/provider-key-resolve.ts): env > stored precedence, 0600/0700 modes, AAD
// binding, corrupt files as tagged results, Cortex file-format compatibility, and that a
// key never reaches console/stdout/stderr or a serialized result. Every test uses its own
// temp dir; none reads the real ~/.reactive-agents.

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { Either } from "effect";
import {
  openProviderKeyStore,
  resolveProviderKeysDir,
  PROVIDER_KEYS_DIR_ENV,
  PROVIDER_KEYS_FILE,
  SECRET_KEY_FILE,
  maskKey,
  redactKey,
  type ProviderKeyStore,
} from "../src/provider-key-store.js";
import { LOCK_FILE, LOCK_STALE_MS } from "../src/provider-key-store-io.js";
import { resolveApiKey, resolveProviderKey, isKeyedProvider } from "../src/provider-key-resolve.js";
import * as pkg from "../src/index.js";

const KEY = "sk-test-SECRETVALUE-0123456789-abcd";
const OTHER = "sk-other-SECRETVALUE-9876543210-wxyz";

let dir: string;
let store: ProviderKeyStore;

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "ra-keys-")), "keys");
  store = openProviderKeyStore({ dir, now: () => 1_000 });
});
afterEach(() => {
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

const mode = (path: string): number => statSync(path).mode & 0o777;
const keysPath = (): string => join(dir, PROVIDER_KEYS_FILE);
const readJson = (): { v: number; keys: Record<string, Record<string, unknown>> } =>
  JSON.parse(readFileSync(keysPath(), "utf8"));

describe("key dir", () => {
  it("REACTIVE_AGENTS_KEYS_DIR overrides the default; blank falls back to ~/.reactive-agents/keys", () => {
    expect(PROVIDER_KEYS_DIR_ENV).toBe("REACTIVE_AGENTS_KEYS_DIR");
    expect(resolveProviderKeysDir({ REACTIVE_AGENTS_KEYS_DIR: "/x/keys" })).toBe("/x/keys");
    expect(resolveProviderKeysDir({ REACTIVE_AGENTS_KEYS_DIR: "  " })).toMatch(/\.reactive-agents[\\/]keys$/);
    expect(resolveProviderKeysDir({})).toMatch(/\.reactive-agents[\\/]keys$/);
  });

  it("a store built from env alone uses the override dir", () => {
    const fromEnv = openProviderKeyStore({ env: { [PROVIDER_KEYS_DIR_ENV]: dir } });
    expect(fromEnv.dir).toBe(dir);
    expect(Either.isRight(fromEnv.set("openai", KEY))).toBe(true);
    const r = resolveProviderKey("openai", { env: { [PROVIDER_KEYS_DIR_ENV]: dir } });
    expect(r.source).toBe("stored");
    expect(r.apiKey).toBe(KEY);
  });
});

describe("store", () => {
  it("seals with 0600 files in a 0700 dir and never writes the key in clear", () => {
    const set = store.set("anthropic", `  ${KEY}  `);
    expect(Either.isRight(set)).toBe(true);
    if (Either.isRight(set)) {
      expect(set.right).toEqual({ id: "anthropic", stored: { masked: "••••abcd", updatedAt: 1_000, preferStored: false }, unreadable: false });
    }
    if (process.platform !== "win32") {
      expect(mode(join(dir, SECRET_KEY_FILE))).toBe(0o600);
      expect(mode(keysPath())).toBe(0o600);
      expect(mode(dir)).toBe(0o700);
    }
    expect(readFileSync(keysPath(), "utf8")).not.toContain(KEY);
    expect(readFileSync(join(dir, SECRET_KEY_FILE)).length).toBe(32);
  });

  it("lists, re-keys, keeps preferStored, removes", () => {
    store.set("anthropic", KEY, true);
    store.set("anthropic", OTHER);
    const st = store.status("anthropic");
    expect(Either.isRight(st) && st.right.stored).toEqual({ masked: "••••wxyz", updatedAt: 1_000, preferStored: true });
    store.set("websearch-tavily", KEY);
    const list = store.list();
    expect(Either.isRight(list) && list.right.map((s) => s.id).sort()).toEqual(["anthropic", "websearch-tavily"]);
    const off = store.setPreferStored("anthropic", false);
    expect(Either.isRight(off) && off.right.stored?.preferStored).toBe(false);
    const rm = store.remove("anthropic");
    expect(Either.isRight(rm) && rm.right.stored).toBeNull();
    expect(Object.keys(readJson().keys)).toEqual(["websearch-tavily"]);
  });

  it("rejects bad input with tagged errors", () => {
    const empty = store.set("openai", "   ");
    expect(Either.isLeft(empty) && empty.left.reason).toBe("empty-key");
    const badId = store.set("../etc/passwd", KEY);
    expect(Either.isLeft(badId) && badId.left._tag).toBe("ProviderKeyStoreError");
    expect(Either.isLeft(badId) && badId.left.reason).toBe("invalid-id");
    const missing = store.setPreferStored("openai", true);
    expect(Either.isLeft(missing) && missing.left.reason).toBe("not-found");
  });

  it("tightens a keys file that picked up group/other bits", () => {
    if (process.platform === "win32") return;
    store.set("openai", KEY);
    chmodSync(keysPath(), 0o644);
    store.status("openai");
    expect(mode(keysPath())).toBe(0o600);
  });
});

describe("tamper and corruption", () => {
  it("an entry moved to another provider fails its AAD check", () => {
    store.set("anthropic", KEY);
    const file = readJson();
    file.keys.openai = file.keys.anthropic!;
    writeFileSync(keysPath(), JSON.stringify(file));
    const st = store.status("openai");
    expect(Either.isRight(st) && st.right).toEqual({ id: "openai", stored: null, unreadable: true });
    const r = resolveProviderKey("openai", { env: {}, store });
    expect(r).toMatchObject({ source: "none", reason: "unreadable" });
    expect(r.apiKey).toBeUndefined();
    expect(resolveProviderKey("anthropic", { env: {}, store }).apiKey).toBe(KEY);
  });

  it("an edited ciphertext is unreadable, not a crash", () => {
    store.set("openai", KEY);
    const file = readJson();
    const data = Buffer.from(String(file.keys.openai!.data), "base64");
    data[0] = data[0]! ^ 0xff;
    file.keys.openai!.data = data.toString("base64");
    writeFileSync(keysPath(), JSON.stringify(file));
    expect(resolveProviderKey("openai", { env: {}, store })).toMatchObject({ source: "none", reason: "unreadable" });
  });

  it("a replaced secret key makes entries unreadable", () => {
    store.set("openai", KEY);
    writeFileSync(join(dir, SECRET_KEY_FILE), randomBytes(32));
    expect(resolveProviderKey("openai", { env: {}, store })).toMatchObject({ source: "none", reason: "unreadable" });
  });

  it("a corrupt keys file or short secret key is a tagged error", () => {
    store.set("openai", KEY);
    writeFileSync(keysPath(), "{not json");
    const st = store.list();
    expect(Either.isLeft(st) && st.left.reason).toBe("corrupt");
    expect(resolveProviderKey("openai", { env: {}, store })).toMatchObject({ source: "none", reason: "store-error" });
    writeFileSync(keysPath(), JSON.stringify({ v: 2, keys: {} }));
    expect(Either.isLeft(store.list())).toBe(true);

    rmSync(keysPath());
    writeFileSync(join(dir, SECRET_KEY_FILE), Buffer.alloc(5));
    const set = store.set("openai", KEY);
    expect(Either.isLeft(set) && set.left.reason).toBe("corrupt");
  });
});

describe("resolveProviderKey precedence: env > stored", () => {
  it("env wins and carries no key, so the adapter keeps reading env itself", () => {
    store.set("anthropic", KEY);
    const r = resolveProviderKey("anthropic", { env: { ANTHROPIC_API_KEY: "env-key" }, store });
    expect(r).toEqual({ id: "anthropic", source: "env", envName: "ANTHROPIC_API_KEY", apiKey: undefined });
  });

  it("env wins without touching the store", () => {
    const untouched = openProviderKeyStore({ dir: join(dir, "never") });
    resolveProviderKey("openai", { env: { OPENAI_API_KEY: "env" }, store: untouched });
    expect(existsSync(untouched.dir)).toBe(false);
  });

  it("a blank env var does not count; the stored key is used", () => {
    store.set("gemini", KEY);
    const r = resolveProviderKey("gemini", { env: { GOOGLE_API_KEY: "  " }, store });
    expect(r.source).toBe("stored");
    expect(r.apiKey).toBe(KEY);
    expect(r.source === "stored" && r.masked).toBe("••••abcd");
  });

  it("preferStored applies only when the host opts in", () => {
    store.set("openai", KEY, true);
    const env = { OPENAI_API_KEY: "env" };
    expect(resolveProviderKey("openai", { env, store }).source).toBe("env");
    expect(resolveProviderKey("openai", { env, store, honorPreferStored: true }).apiKey).toBe(KEY);
    store.setPreferStored("openai", false);
    expect(resolveProviderKey("openai", { env, store, honorPreferStored: true }).source).toBe("env");
  });

  it("no env, no store entry: none / no-key, and reading creates nothing", () => {
    expect(resolveProviderKey("xai", { env: {}, store })).toMatchObject({ source: "none", reason: "no-key" });
    expect(existsSync(join(dir, SECRET_KEY_FILE))).toBe(false);
  });

  it("a stored Ollama key goes only to an https non-loopback endpoint", () => {
    store.set("ollama", KEY);
    expect(resolveProviderKey("ollama", { env: {}, store, ollamaEndpoint: "http://localhost:11434" }))
      .toMatchObject({ source: "none", reason: "withheld" });
    expect(resolveProviderKey("ollama", { env: {}, store, ollamaEndpoint: "http://gpu-box:11434" }))
      .toMatchObject({ source: "none", reason: "withheld" });
    expect(resolveProviderKey("ollama", { env: {}, store, ollamaEndpoint: "https://ollama.com" }).apiKey).toBe(KEY);
  });

  it("resolveApiKey is the seam for non-provider ids (web search)", () => {
    store.set("websearch-tavily", KEY);
    expect(resolveApiKey("websearch-tavily", ["TAVILY_API_KEY"], { env: {}, store }).apiKey).toBe(KEY);
    expect(resolveApiKey("websearch-tavily", ["TAVILY_API_KEY"], { env: { TAVILY_API_KEY: "e" }, store }).source).toBe("env");
    expect(isKeyedProvider("anthropic")).toBe(true);
    expect(isKeyedProvider("test")).toBe(false);
  });
});

describe("file-system hardening (S8)", () => {
  const posix = process.platform !== "win32";

  it("refuses a symlinked secret.key or keys file instead of following it", () => {
    if (!posix) return;
    store.set("openai", KEY);
    const outside = join(dir, "..", "elsewhere.key");
    writeFileSync(outside, randomBytes(32), { mode: 0o600 });
    rmSync(join(dir, SECRET_KEY_FILE));
    symlinkSync(outside, join(dir, SECRET_KEY_FILE));
    const viaSecret = store.set("anthropic", KEY);
    expect(Either.isLeft(viaSecret) && viaSecret.left.reason).toBe("io");
    expect(Either.isLeft(viaSecret) && viaSecret.left.message).toContain("not a regular file");

    rmSync(join(dir, SECRET_KEY_FILE));
    const realKeys = join(dir, "..", "real-keys.json");
    writeFileSync(realKeys, readFileSync(keysPath()), { mode: 0o644 });
    rmSync(keysPath());
    symlinkSync(realKeys, keysPath());
    const list = store.list();
    expect(Either.isLeft(list) && list.left.message).toContain("not a regular file");
    // not followed: the target keeps its mode
    expect(mode(realKeys)).toBe(0o644);
  });

  it("refuses a non-regular keys file (a directory in its place)", () => {
    store.set("openai", KEY);
    rmSync(keysPath());
    mkdirSync(keysPath());
    const st = store.status("openai");
    expect(Either.isLeft(st) && st.left.message).toContain("not a regular file");
  });

  it("refuses a FIFO in place of the keys file without hanging", () => {
    if (!posix) return;
    store.set("openai", KEY);
    rmSync(keysPath());
    execFileSync("mkfifo", [keysPath()]);
    const st = store.status("openai");
    expect(Either.isLeft(st) && st.left.message).toContain("not a regular file");
  });

  it("refuses a symlinked store dir", () => {
    if (!posix) return;
    const real = join(dir, "..", "real-dir");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, dir);
    const set = store.set("openai", KEY);
    expect(Either.isLeft(set) && set.left.message).toContain("not a directory");
    expect(existsSync(join(real, SECRET_KEY_FILE))).toBe(false);
  });

  it("forces an existing 0755 store dir to 0700", () => {
    if (!posix) return;
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    expect(Either.isRight(store.set("openai", KEY))).toBe(true);
    expect(mode(dir)).toBe(0o700);
    chmodSync(dir, 0o755);
    store.list();
    expect(mode(dir)).toBe(0o700);
  });

  it("leaves no temp files behind and fsyncs before rename", () => {
    store.set("openai", KEY);
    store.set("anthropic", OTHER);
    expect(readdirSync(dir).sort()).toEqual([PROVIDER_KEYS_FILE, SECRET_KEY_FILE].sort());
    const io = readFileSync(new URL("../src/provider-key-store-io.ts", import.meta.url), "utf8");
    const write = io.slice(io.indexOf("function writeNewFile"), io.indexOf("function syncDir"));
    expect(write).toContain("fsyncSync(fd)");
    expect(write).toContain("O_EXCL");
  });
});

describe("GCM parameter sizes (S9)", () => {
  it("a truncated auth tag is unreadable, not accepted against fewer bytes", () => {
    store.set("openai", KEY);
    const file = readJson();
    file.keys.openai!.tag = Buffer.from(String(file.keys.openai!.tag), "base64").subarray(0, 8).toString("base64");
    writeFileSync(keysPath(), JSON.stringify(file));
    expect(resolveProviderKey("openai", { env: {}, store })).toMatchObject({ source: "none", reason: "unreadable" });
  });

  it("an entry sealed with a non-12-byte IV is unreadable", () => {
    store.set("openai", OTHER); // creates the secret key
    const secret = readFileSync(join(dir, SECRET_KEY_FILE));
    const iv = randomBytes(16);
    const cipher = createCipheriv("aes-256-gcm", secret, iv);
    cipher.setAAD(Buffer.from("anthropic", "utf8"));
    const data = Buffer.concat([cipher.update(KEY, "utf8"), cipher.final()]);
    const file = readJson();
    file.keys.anthropic = {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
      kid: createHash("sha256").update(secret).digest("hex").slice(0, 8),
      updatedAt: 1,
      preferStored: false,
    };
    writeFileSync(keysPath(), JSON.stringify(file));
    expect(resolveProviderKey("anthropic", { env: {}, store })).toMatchObject({ source: "none", reason: "unreadable" });
  });
});

describe("write lock (S10)", () => {
  it("two processes writing at once both persist every key; a concurrent reader never fails", async () => {
    const script = join(dir, "..", "writer.ts");
    const src = new URL("../src/provider-key-store.ts", import.meta.url).pathname;
    writeFileSync(
      script,
      [
        `import { openProviderKeyStore } from ${JSON.stringify(src)};`,
        `const [dir, prefix, startAt] = process.argv.slice(2);`,
        `const store = openProviderKeyStore({ dir });`,
        `while (Date.now() < Number(startAt)) {}`,
        `if (prefix === "reader") {`,
        `  for (let i = 0; i < 300; i++) {`,
        `    const r = store.list();`,
        `    if (r._tag === "Left") { console.error(r.left.message); process.exit(2); }`,
        `  }`,
        `  process.exit(0);`,
        `}`,
        `for (let i = 0; i < 40; i++) {`,
        `  const r = store.set(prefix + "-" + i, "value-" + prefix + "-" + i);`,
        `  if (r._tag === "Left") { console.error(r.left.message); process.exit(1); }`,
        `}`,
      ].join("\n"),
    );
    const startAt = String(Date.now() + 1_500);
    const run = (prefix: string): Promise<number | null> =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [script, dir, prefix, startAt], { stdio: "inherit" });
        child.on("exit", (code) => resolve(code));
      });
    // A reader runs alongside: readers take no lock, so a rename under them must never fail a read.
    const codes = await Promise.all([run("a"), run("b"), run("reader")]);
    expect(codes).toEqual([0, 0, 0]);
    const ids = Object.keys(readJson().keys);
    expect(ids.length).toBe(80);
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  }, 20_000);

  it("a held lock makes a writer fail after its timeout; a stale lock is broken", () => {
    store.set("openai", KEY);
    const lock = join(dir, LOCK_FILE);
    writeFileSync(lock, "someone-else");
    const quick = openProviderKeyStore({ dir, lockTimeoutMs: 100 });
    const blocked = quick.set("anthropic", OTHER);
    expect(Either.isLeft(blocked) && blocked.left.message).toContain("locked");
    expect(Object.keys(readJson().keys)).toEqual(["openai"]);
    const old = (Date.now() - LOCK_STALE_MS - 5_000) / 1000;
    utimesSync(lock, old, old);
    expect(Either.isRight(quick.set("anthropic", OTHER))).toBe(true);
    expect(Object.keys(readJson().keys).sort()).toEqual(["anthropic", "openai"]);
    expect(existsSync(lock)).toBe(false);
  });
});

describe("invalid ids are not echoed when they look like a key (S12)", () => {
  it("a key typed in the id slot is refused and never echoed, even when it matches the id pattern", () => {
    for (const keyLike of [KEY, "sk-ant-api03-AbCdEfGhIjKlMnOpQrSt", "AIzaSyAbCdEfGhIjKlMnOpQrStUvWx", "x".repeat(10) + "Q9w8E7r6T5y4U3i2O1p0Aa1Bb"]) {
      const r = store.set(keyLike, OTHER);
      expect(Either.isLeft(r) && r.left.reason).toBe("invalid-id");
      const shown = Either.isLeft(r) ? `${r.left.message} ${JSON.stringify(r.left)}` : "";
      expect(shown).not.toContain(keyLike.slice(0, 12));
      expect(shown).not.toContain(keyLike.slice(-8));
    }
    expect(existsSync(keysPath())).toBe(false);
  });

  it("a harmless invalid id is still echoed for the user", () => {
    const r = store.set("../etc/passwd", KEY);
    expect(Either.isLeft(r) && r.left.message).toContain("../etc/passwd");
    expect(Either.isRight(store.set("websearch-tavily", KEY))).toBe(true);
  });
});

describe("Cortex file-format compatibility", () => {
  it("opens an entry sealed with Cortex's algorithm (AES-256-GCM, id as AAD, sha256 kid)", () => {
    const secret = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", secret, iv);
    cipher.setAAD(Buffer.from("anthropic", "utf8"));
    const data = Buffer.concat([cipher.update(KEY, "utf8"), cipher.final()]);
    const entry = {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
      kid: createHash("sha256").update(secret).digest("hex").slice(0, 8),
      updatedAt: 5,
      preferStored: false,
    };
    store.set("openai", OTHER); // creates the dir
    writeFileSync(join(dir, SECRET_KEY_FILE), secret, { mode: 0o600 });
    writeFileSync(keysPath(), JSON.stringify({ v: 1, keys: { anthropic: entry } }, null, 2), { mode: 0o600 });
    expect(resolveProviderKey("anthropic", { env: {}, store }).apiKey).toBe(KEY);
  });
});

describe("a key never reaches logs or serialized results", () => {
  it("console, stdout, stderr, JSON and inspect never show the key", () => {
    const captured: string[] = [];
    const orig = {
      log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug,
      out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr),
    };
    const sink = (...args: unknown[]): void => {
      captured.push(args.map((a) => (typeof a === "string" ? a : inspect(a))).join(" "));
    };
    console.log = sink; console.info = sink; console.warn = sink; console.error = sink; console.debug = sink;
    const writeSink = (chunk: string | Uint8Array): boolean => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    };
    process.stdout.write = writeSink;
    process.stderr.write = writeSink;
    const results: unknown[] = [];
    try {
      results.push(store.set("anthropic", KEY), store.status("anthropic"), store.list());
      const r = resolveProviderKey("anthropic", { env: {}, store });
      results.push(r, { ...r });
      writeFileSync(keysPath(), "{broken");
      results.push(store.list(), resolveProviderKey("anthropic", { env: {}, store }));
      results.push(store.set("../bad", KEY));
      expect(r.apiKey).toBe(KEY);
    } finally {
      console.log = orig.log; console.info = orig.info; console.warn = orig.warn; console.error = orig.error; console.debug = orig.debug;
      process.stdout.write = orig.out;
      process.stderr.write = orig.err;
    }
    const surfaces = [
      ...captured,
      ...results.map((x) => JSON.stringify(x)),
      ...results.map((x) => inspect(x, { depth: 10 })),
      ...results.map((x) => String(x)),
    ];
    for (const s of surfaces) expect(s).not.toContain(KEY);
  });

  it("maskKey / redactKey hide all but the last 4 characters", () => {
    expect(maskKey(KEY)).toBe("••••abcd");
    expect(maskKey("short")).toBe("••••");
    expect(redactKey(`auth failed for ${KEY}`, KEY)).toBe("auth failed for ••••abcd");
  });

  it("the package entry does not export the decrypting internal", () => {
    expect("revealStoredKey" in pkg).toBe(false);
    expect(typeof pkg.resolveProviderKey).toBe("function");
    expect(typeof pkg.openProviderKeyStore).toBe("function");
  });
});
