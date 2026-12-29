// Run: bun run repo test apps/cortex/server/tests/cortex-data-dir.test.ts
//
// Per-user Cortex state (v0.20): where the data dir resolves, that a legacy ./.cortex is used
// (with a notice) and never lost, that `migrateCortexDataDir` copies it without touching it, and
// that a legacy key pair moves into the per-user key store once, where `rax` and builder code
// resolve it with `resolveProviderKey`. Every dir is a temp dir: never the real ~/.reactive-agents.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProviderKeyStore, resolveProviderKey } from "@reactive-agents/llm-provider";
import {
  CORTEX_DATA_DIR_ENV,
  CORTEX_MIGRATE_ENV,
  RUNS_DIR_ENV,
  defaultCortexDataDir,
  isolateRunLedger,
  migrateCortexDataDir,
  prepareCortexStorage,
  resolveCortexDataDir,
} from "../services/cortex-data-dir.js";
import { discoverRunLedgerDbPaths } from "../services/bot-inbox.js";
import {
  installProviderKeyStore,
  migrateLegacyProviderKeys,
  ProviderKeyStore,
  PROVIDER_KEYS_FILE,
  SECRET_KEY_FILE,
} from "../services/provider-key-store.js";

const KEY = "sk-fake-test-0123456789abcdWXYZ";
let root: string;
let cwd: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cortex-data-dir-"));
  cwd = join(root, "project");
  home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
});
afterEach(() => {
  installProviderKeyStore(null);
  rmSync(root, { recursive: true, force: true });
});

/** A legacy `<cwd>/.cortex` with a DB row, a settings file and (optionally) a saved key. */
function makeLegacy(withKey: boolean): string {
  const dir = join(cwd, ".cortex");
  mkdirSync(join(dir, "logs"), { recursive: true });
  const db = new Database(join(dir, "cortex.db"), { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE marker (v TEXT)");
  db.run("INSERT INTO marker (v) VALUES (?)", ["legacy-row"]);
  db.close();
  writeFileSync(join(dir, "ollama-settings.json"), '{"endpoint":null}');
  writeFileSync(join(dir, "logs", "agent-debug.log"), "line\n");
  // As Cortex leaves it (`securePrivateStorage`): the folder 0700, the DB 0600.
  chmodSync(dir, 0o700);
  chmodSync(join(dir, "cortex.db"), 0o600);
  if (withKey) {
    const saved = new ProviderKeyStore({ dir, env: {} }).set("openai", KEY);
    expect(saved.ok).toBe(true);
  }
  return dir;
}

/**
 * Every file under `dir` with its bytes, for "left untouched" checks. SQLite's `-wal`/`-shm`
 * sidecars are skipped: reading a WAL database (even read-only) may create them; the DB file
 * itself must stay byte-identical.
 */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string): void => {
    for (const name of readdirSync(d)) {
      if (name.endsWith("-wal") || name.endsWith("-shm")) continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p, `${rel}${name}/`);
      else out[`${rel}${name}`] = readFileSync(p).toString("base64");
    }
  };
  walk(dir, "");
  return out;
}

describe("resolveCortexDataDir", () => {
  it("defaults to ~/.reactive-agents/cortex when no legacy ./.cortex holds a DB", () => {
    const p = resolveCortexDataDir({ cwd, home, env: {} });
    expect(p.source).toBe("per-user");
    expect(p.dir).toBe(join(home, ".reactive-agents", "cortex"));
    expect(p.dbPath).toBe(join(home, ".reactive-agents", "cortex", "cortex.db"));
    expect(defaultCortexDataDir(home)).toBe(p.dir);
  });

  it("a ./.cortex without cortex.db (e.g. only agent logs) is not legacy data", () => {
    mkdirSync(join(cwd, ".cortex", "logs"), { recursive: true });
    expect(resolveCortexDataDir({ cwd, home, env: {} }).source).toBe("per-user");
  });

  it("uses an existing ./.cortex/cortex.db as is (legacy)", () => {
    makeLegacy(false);
    const p = resolveCortexDataDir({ cwd, home, env: {} });
    expect(p.source).toBe("legacy-cwd");
    expect(p.dbPath).toBe(join(cwd, ".cortex", "cortex.db"));
  });

  it("precedence: dbPath > dataDir > REACTIVE_AGENTS_CORTEX_DIR > legacy > per-user", () => {
    makeLegacy(false);
    const env = { [CORTEX_DATA_DIR_ENV]: "env-dir" };
    expect(resolveCortexDataDir({ cwd, home, env, dataDir: "/abs/data", dbPath: "db/x.db" })).toMatchObject({
      source: "option",
      dbPath: join(cwd, "db", "x.db"),
      dir: join(cwd, "db"),
    });
    expect(resolveCortexDataDir({ cwd, home, env, dataDir: "/abs/data" })).toMatchObject({
      source: "option",
      dbPath: "/abs/data/cortex.db",
    });
    // Relative env values resolve against the start folder.
    expect(resolveCortexDataDir({ cwd, home, env })).toMatchObject({ source: "env", dir: join(cwd, "env-dir") });
    expect(resolveCortexDataDir({ cwd, home, env: { [CORTEX_DATA_DIR_ENV]: "  " } }).source).toBe("legacy-cwd");
  });

  it("keeps :memory: as the DB path", () => {
    expect(resolveCortexDataDir({ cwd, home, env: {}, dbPath: ":memory:" }).dbPath).toBe(":memory:");
  });

  it("delegates to resolveReactiveAgentsHome(env) when explicit home is omitted, preserving explicit home precedence", () => {
    const isoHome = join(root, "isolated-ra-home");
    const expectedDir = join(isoHome, "cortex");

    expect(defaultCortexDataDir(undefined, { REACTIVE_AGENTS_HOME: isoHome })).toBe(expectedDir);
    expect(defaultCortexDataDir(home, { REACTIVE_AGENTS_HOME: isoHome })).toBe(
      join(home, ".reactive-agents", "cortex"),
    );

    const fromEnvHome = resolveCortexDataDir({ cwd, env: { REACTIVE_AGENTS_HOME: isoHome } });
    expect(fromEnvHome).toMatchObject({
      source: "per-user",
      dir: expectedDir,
      dbPath: join(expectedDir, "cortex.db"),
      perUserDir: expectedDir,
    });

    const explicitHomeWins = resolveCortexDataDir({ cwd, home, env: { REACTIVE_AGENTS_HOME: isoHome } });
    expect(explicitHomeWins.dir).toBe(join(home, ".reactive-agents", "cortex"));

    const prevHome = process.env.REACTIVE_AGENTS_HOME;
    const prevCortexDir = process.env[CORTEX_DATA_DIR_ENV];
    try {
      process.env.REACTIVE_AGENTS_HOME = isoHome;
      delete process.env[CORTEX_DATA_DIR_ENV];
      expect(defaultCortexDataDir()).toBe(expectedDir);
      expect(resolveCortexDataDir({ cwd }).dir).toBe(expectedDir);
    } finally {
      if (prevHome === undefined) delete process.env.REACTIVE_AGENTS_HOME;
      else process.env.REACTIVE_AGENTS_HOME = prevHome;
      if (prevCortexDir === undefined) delete process.env[CORTEX_DATA_DIR_ENV];
      else process.env[CORTEX_DATA_DIR_ENV] = prevCortexDir;
    }
  });
});

describe("prepareCortexStorage: a legacy ./.cortex is never lost", () => {
  it("uses legacy data with a notice naming the per-user dir and the migrate switch, changing nothing in it", () => {
    const legacy = makeLegacy(false);
    const before = snapshot(legacy);
    const keysDir = join(root, "keys");
    const s = prepareCortexStorage({ cwd, home, env: {}, keysDir });
    expect(s.placement.source).toBe("legacy-cwd");
    const warn = s.notices.find((n) => n.level === "warn");
    expect(warn?.message).toContain(join(home, ".reactive-agents", "cortex"));
    expect(warn?.message).toContain(`${CORTEX_MIGRATE_ENV}=1`);
    expect(snapshot(legacy)).toEqual(before);
    expect(existsSync(join(home, ".reactive-agents"))).toBe(false);
  });

  it("with migrate: copies to the per-user dir (DB rows, settings, logs), uses it, and leaves the legacy dir byte-identical", () => {
    const legacy = makeLegacy(true);
    const before = snapshot(legacy);
    const keysDir = join(root, "keys");
    const s = prepareCortexStorage({ cwd, home, env: { [CORTEX_MIGRATE_ENV]: "1" }, keysDir });
    const perUser = join(home, ".reactive-agents", "cortex");
    expect(s.dataMigration?._tag).toBe("copied");
    expect(s.placement).toMatchObject({ source: "per-user", dir: perUser, dbPath: join(perUser, "cortex.db") });
    const db = new Database(join(perUser, "cortex.db"), { readonly: true });
    expect(db.query("SELECT v FROM marker").all()).toEqual([{ v: "legacy-row" }]);
    db.close();
    expect(readFileSync(join(perUser, "ollama-settings.json"), "utf8")).toBe('{"endpoint":null}');
    expect(existsSync(join(perUser, "logs", "agent-debug.log"))).toBe(true);
    // Keys go to the key store, not the data dir.
    expect(existsSync(join(perUser, SECRET_KEY_FILE))).toBe(false);
    expect(s.keysMigration?._tag).toBe("copied");
    expect(resolveProviderKey("openai", { env: {}, store: openProviderKeyStore({ dir: keysDir }) }).apiKey).toBe(KEY);
    expect(statSync(join(perUser, "cortex.db")).mode & 0o777).toBe(0o600);
    expect(snapshot(legacy)).toEqual(before);
    // The next start from the same folder (no migrate switch) uses the copy and reports the old dir.
    const next = prepareCortexStorage({ cwd, home, env: {}, keysDir });
    expect(next.placement).toMatchObject({ source: "per-user", dir: perUser, supersededLegacyDir: legacy });
    expect(next.keysMigration).toBeUndefined();
    expect(next.notices.some((n) => n.message.includes("no longer read"))).toBe(true);
    expect(next.notices.some((n) => n.level === "warn")).toBe(false);
    expect(snapshot(legacy)).toEqual(before);
  });

  it("migrate never overwrites a non-empty per-user dir", () => {
    const legacy = makeLegacy(false);
    const perUser = join(home, ".reactive-agents", "cortex");
    mkdirSync(perUser, { recursive: true });
    writeFileSync(join(perUser, "cortex.db"), "existing");
    const s = prepareCortexStorage({ cwd, home, env: {}, keysDir: join(root, "keys"), migrateLegacyData: true });
    expect(s.dataMigration?._tag).toBe("target-not-empty");
    expect(s.placement.dir).toBe(legacy);
    expect(readFileSync(join(perUser, "cortex.db"), "utf8")).toBe("existing");
  });

  it("migrateCortexDataDir reports a missing source", () => {
    expect(migrateCortexDataDir(join(root, "nope"), join(root, "to"))._tag).toBe("no-source");
    expect(existsSync(join(root, "to"))).toBe(false);
  });
});

describe("migrateLegacyProviderKeys: once, never overwriting", () => {
  it("copies the pair byte for byte (0600), then reports already-migrated", () => {
    const legacy = makeLegacy(true);
    const keysDir = join(root, "keys");
    expect(migrateLegacyProviderKeys(legacy, keysDir)._tag).toBe("copied");
    for (const f of [SECRET_KEY_FILE, PROVIDER_KEYS_FILE]) {
      expect(readFileSync(join(keysDir, f)).equals(readFileSync(join(legacy, f)))).toBe(true);
      expect(statSync(join(keysDir, f)).mode & 0o777).toBe(0o600);
    }
    // A later key saved through Cortex changes provider-keys.json; the next start does not recopy.
    expect(new ProviderKeyStore({ dir: keysDir, env: {} }).set("groq", `${KEY}-g`).ok).toBe(true);
    const after = readFileSync(join(keysDir, PROVIDER_KEYS_FILE));
    expect(migrateLegacyProviderKeys(legacy, keysDir)._tag).toBe("already-migrated");
    expect(readFileSync(join(keysDir, PROVIDER_KEYS_FILE)).equals(after)).toBe(true);
  });

  it("leaves a per-user store that already has other keys untouched", () => {
    const legacy = makeLegacy(true);
    const keysDir = join(root, "keys");
    expect(openProviderKeyStore({ dir: keysDir }).set("anthropic", "sk-ant-fake-0000111122223333")._tag).toBe("Right");
    const before = snapshot(keysDir);
    const legacyBefore = snapshot(legacy);
    const m = migrateLegacyProviderKeys(legacy, keysDir);
    expect(m._tag).toBe("target-not-empty");
    expect(snapshot(keysDir)).toEqual(before);
    expect(snapshot(legacy)).toEqual(legacyBefore);
    const s = prepareCortexStorage({ cwd, home, env: {}, keysDir, migrateLegacyData: true });
    expect(s.notices.some((n) => n.level === "warn" && n.message.includes("were not copied"))).toBe(true);
  });

  it("a plain start never copies keys (a cloned repo's .cortex could carry an attacker's pair); it says how to", () => {
    makeLegacy(true);
    const keysDir = join(root, "keys");
    const s = prepareCortexStorage({ cwd, home, env: {}, keysDir });
    expect(s.keysMigration).toBeUndefined();
    expect(existsSync(keysDir)).toBe(false);
    const warn = s.notices.find((n) => n.message.includes("are not read"));
    expect(warn?.message).toContain(`${CORTEX_MIGRATE_ENV}=1`);
  });

  it("after an explicit copy, tells the user to delete the legacy secret.key", () => {
    const legacy = makeLegacy(true);
    const s = prepareCortexStorage({ cwd, home, env: {}, keysDir: join(root, "keys"), migrateLegacyData: true });
    expect(s.keysMigration?._tag).toBe("copied");
    expect(s.notices.some((n) => n.message.includes(`Delete ${join(legacy, SECRET_KEY_FILE)}`))).toBe(true);
  });

  it("refuses a key source that is not private to the user, or a symlinked key file", () => {
    const legacy = makeLegacy(true);
    const keysDir = join(root, "keys");
    chmodSync(join(legacy, SECRET_KEY_FILE), 0o644);
    const loose = migrateLegacyProviderKeys(legacy, keysDir);
    expect(loose._tag).toBe("untrusted-source");
    expect(existsSync(keysDir)).toBe(false);
    chmodSync(join(legacy, SECRET_KEY_FILE), 0o600);

    // A cloned repo's dir (git uses the umask: 0755) is refused too.
    chmodSync(legacy, 0o755);
    expect(migrateLegacyProviderKeys(legacy, keysDir)._tag).toBe("untrusted-source");
    chmodSync(legacy, 0o700);

    // A symlink to someone else's key file is refused, never followed.
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o700 });
    writeFileSync(join(elsewhere, SECRET_KEY_FILE), readFileSync(join(legacy, SECRET_KEY_FILE)), { mode: 0o600 });
    rmSync(join(legacy, SECRET_KEY_FILE));
    symlinkSync(join(elsewhere, SECRET_KEY_FILE), join(legacy, SECRET_KEY_FILE));
    const linked = migrateLegacyProviderKeys(legacy, keysDir);
    expect(linked._tag).toBe("untrusted-source");
    expect(linked._tag === "untrusted-source" && linked.reason).toContain("symbolic link");
    expect(existsSync(keysDir)).toBe(false);
  });
});

describe("a ./.cortex that is not private to the user is never opened", () => {
  it("a 0755 ./.cortex (as git clones it) is ignored with a notice, never used or copied", () => {
    const legacy = makeLegacy(true);
    chmodSync(legacy, 0o755);
    const s = prepareCortexStorage({ cwd, home, env: {}, keysDir: join(root, "keys"), migrateLegacyData: true });
    expect(s.placement.source).toBe("per-user");
    expect(s.placement.untrustedLegacy?.dir).toBe(legacy);
    expect(s.dataMigration).toBeUndefined();
    expect(existsSync(join(root, "keys"))).toBe(false);
    expect(s.notices.some((n) => n.level === "warn" && n.message.includes(`ignoring ${legacy}`))).toBe(true);
  });

  it("a symlinked ./.cortex is ignored", () => {
    const real = join(root, "real-cortex");
    mkdirSync(real, { mode: 0o700 });
    writeFileSync(join(real, "cortex.db"), "", { mode: 0o600 });
    symlinkSync(real, join(cwd, ".cortex"));
    const p = resolveCortexDataDir({ cwd, home, env: {} });
    expect(p.source).toBe("per-user");
    expect(p.untrustedLegacy?.reason).toContain("symbolic link");
  });

  it("nothing to migrate without a complete pair or when source is the store", () => {
    const keysDir = join(root, "keys");
    expect(migrateLegacyProviderKeys(join(root, "empty"), keysDir)._tag).toBe("nothing-to-migrate");
    expect(migrateLegacyProviderKeys(keysDir, keysDir)._tag).toBe("nothing-to-migrate");
    expect(existsSync(keysDir)).toBe(false);
  });
});

describe("isolateRunLedger: an isolated desk reads only its own run ledger", () => {
  const touchLedger = (base: string, agentId: string): string => {
    const dir = join(base, agentId);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "runs.db");
    writeFileSync(file, "");
    return file;
  };

  it("REACTIVE_AGENTS_CORTEX_DIR points the run ledger at <dataDir>/runs and hides a sibling instance's agents", () => {
    // Two sibling instances share one machine: the other one's agents sit in `home/.reactive-agents`.
    const foreign = touchLedger(join(home, ".reactive-agents"), "qa-peer");
    const placement = resolveCortexDataDir({ cwd, home, env: { [CORTEX_DATA_DIR_ENV]: join(root, "desk") } });
    const env: Record<string, string | undefined> = {};
    const base = isolateRunLedger(placement, env);
    expect(base).toBe(join(root, "desk", "runs"));
    expect(env[RUNS_DIR_ENV]).toBe(base);

    const own = touchLedger(base!, "my-bot");
    // Before the fix `discoverRunLedgerDbPaths({ home })` merged every `~/.reactive-agents/*/runs.db`.
    expect(discoverRunLedgerDbPaths({ env })).toEqual([own]);
    expect(discoverRunLedgerDbPaths({ home })).toEqual([foreign]); // the un-isolated reader still sees the sibling
  });

  it("an explicit dataDir option isolates too", () => {
    const placement = resolveCortexDataDir({ cwd, home, dataDir: "desk2", env: {} });
    const env: Record<string, string | undefined> = {};
    expect(isolateRunLedger(placement, env)).toBe(join(cwd, "desk2", "runs"));
  });

  it("a base the user already set wins and is not replaced", () => {
    const placement = resolveCortexDataDir({ cwd, home, env: { [CORTEX_DATA_DIR_ENV]: join(root, "desk") } });
    const env: Record<string, string | undefined> = { [RUNS_DIR_ENV]: join(root, "mine") };
    expect(isolateRunLedger(placement, env)).toBeUndefined();
    expect(env[RUNS_DIR_ENV]).toBe(join(root, "mine"));
    const blank: Record<string, string | undefined> = { [RUNS_DIR_ENV]: "   " };
    expect(isolateRunLedger(placement, blank)).toBe(join(root, "desk", "runs"));
  });

  it("the per-user desk keeps reading ~/.reactive-agents (rax agents still show as external)", () => {
    const placement = resolveCortexDataDir({ cwd, home, env: {} });
    expect(placement.source).toBe("per-user");
    const env: Record<string, string | undefined> = {};
    expect(isolateRunLedger(placement, env)).toBeUndefined();
    expect(env[RUNS_DIR_ENV]).toBeUndefined();
  });

  it("a legacy ./.cortex desk and an in-memory DB are left alone", () => {
    const legacy = { dir: join(cwd, ".cortex"), dbPath: join(cwd, ".cortex", "cortex.db"), source: "legacy-cwd" } as const;
    const memory = { dir: cwd, dbPath: ":memory:", source: "option" } as const;
    const env: Record<string, string | undefined> = {};
    expect(isolateRunLedger(legacy, env)).toBeUndefined();
    expect(isolateRunLedger(memory, env)).toBeUndefined();
    expect(env[RUNS_DIR_ENV]).toBeUndefined();
  });
});

describe("one key store for Cortex, rax and builder code", () => {
  it("a key saved through Cortex is the key resolveProviderKey returns (default dir via REACTIVE_AGENTS_KEYS_DIR)", () => {
    const keysDir = join(root, "keys");
    const env = { REACTIVE_AGENTS_KEYS_DIR: keysDir };
    // Cortex with no explicit dir resolves the same per-user store the framework does.
    const cortex = new ProviderKeyStore({ env });
    expect(cortex.dir).toBe(keysDir);
    expect(cortex.set("openai", KEY).ok).toBe(true);
    const r = resolveProviderKey("openai", { env });
    expect(r.source).toBe("stored");
    expect(r.apiKey).toBe(KEY);
    // The API side still sees only a mask.
    const status = cortex.status("openai");
    expect(status.ok && status.value.stored?.masked).toBe("••••WXYZ");
    expect(JSON.stringify(status)).not.toContain(KEY);
  });

  it("Cortex's 'use stored key' choice is the framework's honorPreferStored", () => {
    const keysDir = join(root, "keys");
    const env: Record<string, string | undefined> = { REACTIVE_AGENTS_KEYS_DIR: keysDir, OPENAI_API_KEY: "env-key" };
    const cortex = new ProviderKeyStore({ env });
    expect(cortex.set("openai", KEY, true).ok).toBe(true);
    expect(cortex.keyForAgent("openai")).toBe(KEY);
    expect(resolveProviderKey("openai", { env, honorPreferStored: true }).apiKey).toBe(KEY);
    // rax / builder default: env wins.
    expect(resolveProviderKey("openai", { env }).source).toBe("env");
  });

  it("startCortexServer leaves a data dir's key pair alone on a plain start", async () => {
    const dataDir = join(root, "data");
    const keysDir = join(root, "keys");
    expect(new ProviderKeyStore({ dir: dataDir, env: {} }).set("openai", KEY).ok).toBe(true);
    const { startCortexServer } = await import("../index.js");
    const server = await startCortexServer({ port: 0, dataDir, keysDir, openBrowser: false });
    try {
      expect(existsSync(join(keysDir, SECRET_KEY_FILE))).toBe(false);
    } finally {
      await server.stop();
    }
  }, 30_000);

  it("startCortexServer with migrateLegacyData copies a key pair from its data dir into the key store and serves only the mask", async () => {
    const dataDir = join(root, "data");
    const keysDir = join(root, "keys");
    expect(new ProviderKeyStore({ dir: dataDir, env: {} }).set("openai", KEY).ok).toBe(true);
    chmodSync(dataDir, 0o700);
    const { startCortexServer } = await import("../index.js");
    const server = await startCortexServer({ port: 0, dataDir, keysDir, migrateLegacyData: true, openBrowser: false });
    try {
      expect(existsSync(join(dataDir, "cortex.db"))).toBe(true);
      expect(readFileSync(join(keysDir, SECRET_KEY_FILE)).equals(readFileSync(join(dataDir, SECRET_KEY_FILE)))).toBe(true);
      const res = await fetch(`http://127.0.0.1:${server.port}/api/settings/keys`);
      const body = await res.text();
      expect(res.status).toBe(200);
      expect(body).toContain("••••WXYZ");
      expect(body).not.toContain(KEY);
      expect(resolveProviderKey("openai", { env: {}, store: openProviderKeyStore({ dir: keysDir }) }).apiKey).toBe(KEY);
    } finally {
      await server.stop();
    }
  }, 30_000);
});
