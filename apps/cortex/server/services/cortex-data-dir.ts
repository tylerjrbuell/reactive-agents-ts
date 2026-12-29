/**
 * Where Cortex keeps its data (the SQLite DB, Ollama and voice settings, logs).
 *
 * Cortex state is per user (owner ruling 2026-11-30): starting Cortex from any folder shows the
 * same desk, agents and MCP servers. The data dir resolves, first match wins:
 *
 * 1. an explicit `dbPath` (its directory) or `dataDir` option (embedders, tests, `rax cortex`);
 * 2. `REACTIVE_AGENTS_CORTEX_DIR` (same naming as `REACTIVE_AGENTS_KEYS_DIR`,
 *    `REACTIVE_AGENTS_MCP_AUTH_DIR`); relative values resolve against the cwd;
 * 3. `./.cortex` when it already holds a `cortex.db` (the pre-0.20 default): used as is, with a
 *    notice naming the per-user dir and how to move there. Never ignored, moved or deleted; once
 *    copied (the per-user dir's `migrated-from.json` names it) the copy is used and the old dir
 *    is reported as no longer read. Only a folder private to the current user (owner, mode
 *    0700, not a symlink) counts: a `.cortex/` from a cloned repository is ignored with a notice;
 * 4. `~/.reactive-agents/cortex`.
 *
 * {@link migrateCortexDataDir} copies a legacy `./.cortex` into the per-user dir when that dir is
 * empty; the source is left untouched. Cortex runs it at startup when asked
 * (`REACTIVE_AGENTS_CORTEX_MIGRATE=1` or the `migrateLegacyData` option).
 *
 * Provider keys do not live here: they are in the per-user key store (`~/.reactive-agents/keys`,
 * see `provider-key-store.ts`). Nothing here throws: operations return tagged results.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { resolveReactiveAgentsHome } from "@reactive-agents/core";
import { resolveProviderKeysDir } from "@reactive-agents/llm-provider";
import { snapshotDatabase } from "../db/schema.js";
import { cortexEnv } from "../env-config.js";
import { errorMessage, notPrivateReason } from "./private-path.js";
import {
  hasUnmigratedLegacyKeys,
  migrateLegacyProviderKeys,
  PROVIDER_KEYS_FILE,
  SECRET_KEY_FILE,
  type ProviderKeysMigration,
} from "./provider-key-store.js";

/** Env var that sets the Cortex data dir (wins over a legacy `./.cortex` and the per-user default). */
export const CORTEX_DATA_DIR_ENV = "REACTIVE_AGENTS_CORTEX_DIR";
/** Env var that asks startup to copy a legacy `./.cortex` into the per-user dir (`1`). */
export const CORTEX_MIGRATE_ENV = "REACTIVE_AGENTS_CORTEX_MIGRATE";
/** The SQLite file name inside the data dir. */
export const CORTEX_DB_FILE = "cortex.db";
/** The pre-0.20 data dir name, relative to the server's cwd. */
export const LEGACY_CORTEX_DIR_NAME = ".cortex";

/**
 * Default per-user Cortex data directory.
 *
 * Uses `<home>/.reactive-agents/cortex` when an explicit `home` is provided; otherwise delegates
 * to call-time `resolveReactiveAgentsHome(env)` (honoring `REACTIVE_AGENTS_HOME`).
 */
export function defaultCortexDataDir(
  home?: string,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const explicitHome = nonBlank(home);
  if (explicitHome !== undefined) {
    return join(explicitHome, ".reactive-agents", "cortex");
  }
  return join(resolveReactiveAgentsHome(env ?? cortexEnv().raw), "cortex");
}

/** How the data dir was chosen. */
export type CortexDataDirSource = "option" | "env" | "legacy-cwd" | "per-user";

/** The resolved data dir. */
export interface CortexDataDirPlacement {
  /** Directory holding `cortex.db` and the settings files. */
  readonly dir: string;
  /** Path of the SQLite DB. */
  readonly dbPath: string;
  readonly source: CortexDataDirSource;
  /** The per-user default, for notices (`~/.reactive-agents/cortex`). */
  readonly perUserDir: string;
  /** A `./.cortex` here that was already copied into the per-user dir: kept on disk, no longer read. */
  readonly supersededLegacyDir?: string;
  /** A `./.cortex` here that is not private to the current user: not used, reported with the reason. */
  readonly untrustedLegacy?: { readonly dir: string; readonly reason: string };
}

/** Inputs of {@link resolveCortexDataDir}. */
export interface ResolveCortexDataDirInput {
  /** Explicit DB path (wins over everything; its directory is the data dir). */
  readonly dbPath?: string;
  /** Explicit data dir (the DB is `<dataDir>/cortex.db`). */
  readonly dataDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Folder Cortex was started from (default `process.cwd()`). */
  readonly cwd?: string;
  /** Home dir for the per-user default (default `os.homedir()`). */
  readonly home?: string;
}

const nonBlank = (v: string | undefined): string | undefined => {
  const t = v?.trim();
  return t ? t : undefined;
};

/** Pick the data dir (see the module doc for the order). Pure apart from one `existsSync`. */
export function resolveCortexDataDir(input: ResolveCortexDataDirInput = {}): CortexDataDirPlacement {
  const cwd = input.cwd ?? process.cwd();
  const env = input.env ?? cortexEnv().raw;
  const perUserDir = defaultCortexDataDir(input.home, env);
  const abs = (p: string): string => (isAbsolute(p) ? p : resolve(cwd, p));
  const dbPath = nonBlank(input.dbPath);
  if (dbPath !== undefined) {
    // `:memory:` and other non-file DBs keep their path; their "dir" is only used for settings files.
    const path = dbPath === ":memory:" ? dbPath : abs(dbPath);
    return { dir: dbPath === ":memory:" ? cwd : dirname(path), dbPath: path, source: "option", perUserDir };
  }
  const explicitDir = nonBlank(input.dataDir);
  if (explicitDir !== undefined) {
    const dir = abs(explicitDir);
    return { dir, dbPath: join(dir, CORTEX_DB_FILE), source: "option", perUserDir };
  }
  const fromEnv = nonBlank(env[CORTEX_DATA_DIR_ENV]);
  if (fromEnv !== undefined) {
    const dir = abs(fromEnv);
    return { dir, dbPath: join(dir, CORTEX_DB_FILE), source: "env", perUserDir };
  }
  const legacy = resolve(cwd, LEGACY_CORTEX_DIR_NAME);
  const perUser = { dir: perUserDir, dbPath: join(perUserDir, CORTEX_DB_FILE), source: "per-user", perUserDir } as const;
  if (legacy !== resolve(perUserDir) && existsSync(join(legacy, CORTEX_DB_FILE))) {
    // Already copied by `migrateCortexDataDir`: the per-user copy wins and the old dir is reported.
    if (migratedSources(perUserDir).includes(legacy)) return { ...perUser, supersededLegacyDir: legacy };
    // Only the user's own private dir (Cortex makes it 0700). A `.cortex/` shipped in a cloned
    // repo (0755, or a symlink) could carry MCP servers that spawn commands: never opened.
    const untrusted = notPrivateReason(legacy) ?? notPrivateReason(join(legacy, CORTEX_DB_FILE));
    if (untrusted !== undefined) return { ...perUser, untrustedLegacy: { dir: legacy, reason: untrusted } };
    return { dir: legacy, dbPath: join(legacy, CORTEX_DB_FILE), source: "legacy-cwd", perUserDir };
  }
  return perUser;
}

/** Env var the framework reads as the base directory of every agent's `runs.db` (default `~/.reactive-agents`). */
export const RUNS_DIR_ENV = "REACTIVE_AGENTS_RUNS_DIR";

/**
 * Keep an isolated desk's run ledger inside its own data dir.
 *
 * The framework writes each agent's `runs.db` under `~/.reactive-agents/<agentId>/` and the
 * Autonomics/Inbox ledger reads the `runs.db` of every agent directory below the same base, so two desks on one machine
 * saw each other's agents. When the data dir was chosen explicitly (`REACTIVE_AGENTS_CORTEX_DIR`, or
 * the `dataDir`/`dbPath` option) this points the framework's own override ({@link RUNS_DIR_ENV}) at
 * `<dataDir>/runs`, so writes, reads, crash recovery and the ledger all agree and stay in the desk.
 * Left alone: the per-user and legacy `./.cortex` desks (they keep reading `~/.reactive-agents`, so
 * runs started from `rax` still show as external agents), an in-memory DB, and a base the user
 * already set. Mutates `env` (`writableProcessEnv()` in production); returns the base it set, else `undefined`.
 */
export function isolateRunLedger(
  placement: Pick<CortexDataDirPlacement, "dir" | "dbPath" | "source">,
  env: Record<string, string | undefined>,
): string | undefined {
  if (placement.source !== "env" && placement.source !== "option") return undefined;
  if (placement.dbPath === ":memory:") return undefined;
  if (nonBlank(env[RUNS_DIR_ENV]) !== undefined) return undefined;
  const base = join(placement.dir, "runs");
  env[RUNS_DIR_ENV] = base;
  return base;
}

/** File in the per-user dir recording which legacy dirs were copied into it. */
export const MIGRATED_FROM_FILE = "migrated-from.json";

/** Legacy dirs recorded as copied into `perUserDir` (empty when none or unreadable). */
function migratedSources(perUserDir: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(perUserDir, MIGRATED_FROM_FILE), "utf8"));
    if (typeof parsed !== "object" || parsed === null || !("from" in parsed) || !Array.isArray(parsed.from)) return [];
    return parsed.from.filter((v: unknown): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

/** The notice printed when Cortex uses a legacy `./.cortex`. */
export function legacyDataDirNotice(placement: CortexDataDirPlacement): string {
  return (
    `using ${placement.dir} (data from an older Cortex in this folder). Cortex now keeps its data per user ` +
    `in ${placement.perUserDir}, so it shows the same desk from any folder. To move this data there, restart ` +
    `once with ${CORTEX_MIGRATE_ENV}=1 (copies; ${placement.dir} is left untouched). To keep using this ` +
    `folder's data, set ${CORTEX_DATA_DIR_ENV}=${placement.dir}.`
  );
}

/** Outcome of {@link migrateCortexDataDir}. */
export type CortexDataMigration =
  | { readonly _tag: "copied"; readonly from: string; readonly to: string }
  | { readonly _tag: "no-source"; readonly from: string }
  | { readonly _tag: "target-not-empty"; readonly to: string }
  | { readonly _tag: "failed"; readonly message: string };

const isEmptyDir = (dir: string): boolean => !existsSync(dir) || readdirSync(dir).length === 0;

/**
 * Copy the Cortex data in `from` (a legacy `./.cortex`) into `to` (the per-user dir) when `to`
 * is missing or empty. The DB is copied with `VACUUM INTO`, a consistent snapshot even with a
 * WAL; other files are copied as is, except the provider key files (they move to the per-user
 * key store, `migrateLegacyProviderKeys`). `from` is never modified or deleted. On failure the
 * partial copy in `to` (created here) is removed, so a retry starts clean.
 */
export function migrateCortexDataDir(from: string, to: string): CortexDataMigration {
  const sourceDb = join(from, CORTEX_DB_FILE);
  if (!existsSync(sourceDb)) return { _tag: "no-source", from };
  if (!isEmptyDir(to)) return { _tag: "target-not-empty", to };
  const createdTo = !existsSync(to);
  try {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    const skip = new Set([CORTEX_DB_FILE, `${CORTEX_DB_FILE}-wal`, `${CORTEX_DB_FILE}-shm`, SECRET_KEY_FILE, PROVIDER_KEYS_FILE]);
    for (const name of readdirSync(from)) {
      if (skip.has(name)) continue;
      cpSync(join(from, name), join(to, name), { recursive: true, errorOnExist: true, force: false });
    }
    const target = join(to, CORTEX_DB_FILE);
    snapshotDatabase(sourceDb, target);
    // Recorded so later starts from the same folder use the copy instead of the old dir.
    writeFileSync(join(to, MIGRATED_FROM_FILE), `${JSON.stringify({ from: [resolve(from)], at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== "win32") {
      chmodSync(to, 0o700);
      chmodSync(target, 0o600);
    }
    return { _tag: "copied", from, to };
  } catch (e) {
    try {
      if (createdTo) rmSync(to, { recursive: true, force: true });
      else for (const name of readdirSync(to)) rmSync(join(to, name), { recursive: true, force: true });
    } catch {
      // best effort: a partial copy is reported and the source is intact
    }
    return { _tag: "failed", message: errorMessage(e) };
  }
}

/** A line `startCortexServer` logs about storage. */
export interface StorageNotice {
  readonly level: "info" | "warn";
  readonly message: string;
}

/** Inputs of {@link prepareCortexStorage}. */
export interface PrepareCortexStorageInput extends ResolveCortexDataDirInput {
  /** Provider key store dir (default `REACTIVE_AGENTS_KEYS_DIR`, else `~/.reactive-agents/keys`). */
  readonly keysDir?: string;
  /** Copy a legacy `./.cortex` into the per-user dir first (default `REACTIVE_AGENTS_CORTEX_MIGRATE=1`). */
  readonly migrateLegacyData?: boolean;
}

/** Where Cortex stores data and keys for this start, and what changed. */
export interface CortexStorage {
  readonly placement: CortexDataDirPlacement;
  readonly keysDir: string;
  readonly dataMigration?: CortexDataMigration;
  /** Set only when a migration was requested (keys never move on a plain start). */
  readonly keysMigration?: ProviderKeysMigration;
  readonly notices: readonly StorageNotice[];
}

/**
 * Resolve the data dir and, only when asked (`REACTIVE_AGENTS_CORTEX_MIGRATE=1` or
 * `migrateLegacyData`), copy legacy data and its key pair into the per-user dirs. Called by
 * `startCortexServer` before the DB is opened. Never deletes
 * or overwrites anything; every decision a user should know about is a {@link StorageNotice}.
 */
export function prepareCortexStorage(input: PrepareCortexStorageInput = {}): CortexStorage {
  const env = input.env ?? cortexEnv().raw;
  const notices: StorageNotice[] = [];
  let placement = resolveCortexDataDir(input);
  // Where pre-0.20 keys sit: the old data dir, also after its data was copied to the per-user dir.
  const keysSource = placement.dir;
  let dataMigration: CortexDataMigration | undefined;

  const migrate = input.migrateLegacyData ?? env[CORTEX_MIGRATE_ENV]?.trim() === "1";
  if (migrate && placement.source === "legacy-cwd") {
    dataMigration = migrateCortexDataDir(placement.dir, placement.perUserDir);
    if (dataMigration._tag === "copied") {
      notices.push({
        level: "info",
        message: `copied ${dataMigration.from} to ${dataMigration.to}; Cortex now uses ${dataMigration.to}. ${dataMigration.from} was left untouched: remove it once you are satisfied.`,
      });
      placement = { ...placement, dir: placement.perUserDir, dbPath: join(placement.perUserDir, CORTEX_DB_FILE), source: "per-user" };
    } else if (dataMigration._tag === "target-not-empty") {
      notices.push({ level: "warn", message: `not migrating ${placement.dir}: ${dataMigration.to} is not empty. Move or merge it by hand; nothing was copied.` });
    } else if (dataMigration._tag === "failed") {
      notices.push({ level: "warn", message: `could not copy ${placement.dir} to ${placement.perUserDir} (${dataMigration.message}); nothing was changed in ${placement.dir}.` });
    }
  } else if (migrate) {
    notices.push({ level: "info", message: `${CORTEX_MIGRATE_ENV}: no ./${LEGACY_CORTEX_DIR_NAME}/${CORTEX_DB_FILE} in use here; nothing to migrate.` });
  }
  if (placement.source === "legacy-cwd") notices.push({ level: "warn", message: legacyDataDirNotice(placement) });
  if (placement.supersededLegacyDir !== undefined) {
    notices.push({
      level: "info",
      message: `${placement.supersededLegacyDir} was copied to ${placement.dir} earlier and is no longer read; remove it once you are satisfied.`,
    });
  }
  if (placement.untrustedLegacy !== undefined) {
    notices.push({
      level: "warn",
      message: `ignoring ${placement.untrustedLegacy.dir}: ${placement.untrustedLegacy.reason}. Cortex only opens a data folder private to you (it could come from a downloaded repository). If it is yours, run \`chmod 700 ${placement.untrustedLegacy.dir}\` and restart.`,
    });
  }

  // Keys move only on an explicit request: a key pair copied on a plain start could be an
  // attacker's (a cloned repo's `.cortex/`), so the user's prompts would bill to their account.
  const keysDir = input.keysDir?.trim() ? resolve(input.cwd ?? process.cwd(), input.keysDir) : resolveProviderKeysDir(env);
  let keysMigration: ProviderKeysMigration | undefined;
  if (migrate) {
    keysMigration = migrateLegacyProviderKeys(keysSource, keysDir);
    if (keysMigration._tag === "copied") {
      notices.push({
        level: "info",
        message: `provider keys copied from ${keysMigration.from} to the per-user key store ${keysMigration.to} (shared with rax). Delete ${join(keysMigration.from, SECRET_KEY_FILE)} and ${join(keysMigration.from, PROVIDER_KEYS_FILE)}: they are no longer read.`,
      });
    } else if (keysMigration._tag === "target-not-empty") {
      notices.push({
        level: "warn",
        message: `provider keys in ${keysMigration.from} were not copied: the per-user key store ${keysMigration.to} already has keys, and Cortex uses those. Re-enter any missing key in Settings · Providers.`,
      });
    } else if (keysMigration._tag === "untrusted-source") {
      notices.push({ level: "warn", message: `provider keys in ${keysMigration.from} were not copied: ${keysMigration.reason}.` });
    } else if (keysMigration._tag === "failed") {
      notices.push({ level: "warn", message: `could not copy provider keys into ${keysDir} (${keysMigration.message}); they stay in ${keysSource}.` });
    }
  } else if (hasUnmigratedLegacyKeys(keysSource, keysDir)) {
    notices.push({
      level: "warn",
      message: `provider keys saved in ${keysSource} are not read: Cortex keeps keys in the per-user store ${keysDir} (shared with rax). To copy them there, restart once with ${CORTEX_MIGRATE_ENV}=1, or re-enter them in Settings · Providers.`,
    });
  }
  return { placement, keysDir, ...(dataMigration ? { dataMigration } : {}), ...(keysMigration ? { keysMigration } : {}), notices };
}
