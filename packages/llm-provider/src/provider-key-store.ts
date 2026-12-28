/**
 * Per-user store of provider API keys, encrypted at rest (AES-256-GCM, `node:crypto`).
 *
 * One store per user, shared by builder code, `rax` and Cortex, so a key saved once is
 * seen by every tool. Default dir `~/.reactive-agents/keys/`; `REACTIVE_AGENTS_KEYS_DIR`
 * overrides it (read at call time, so a test preload or host app can redirect it).
 *
 * Files (same format as Cortex's `provider-key-store.ts`, so Cortex can move its files here):
 * - `secret.key`: 32 random bytes, created once with mode 0600 and never overwritten
 *   (replacing it would make every stored key unreadable).
 * - `provider-keys.json`: one sealed entry per id (iv, auth tag, ciphertext, and the id as
 *   AAD, so an entry moved to another id fails to open), mode 0600, written atomically
 *   (fsynced temp file + rename) under a lock file, so concurrent writers do not lose a key.
 *
 * File-system hardening (symlink/non-regular refusal, owner check, 0700 dir, fsync, lock)
 * lives in `provider-key-store-io.ts`. Entries with any IV other than 12 bytes or any auth
 * tag other than 16 bytes are refused as unreadable.
 *
 * The store API never returns a key: only a mask (`••••last4`). Decryption is reachable only
 * through {@link revealStoredKey}, which the package does not export; `resolveProviderKey`
 * (provider-key-resolve.ts) is its sole caller. Reading the store is always an explicit
 * call: nothing in the framework reads it implicitly.
 *
 * Nothing here throws: every operation returns an `Either` with a tagged error whose message
 * never contains a key.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { Either } from "effect";
import { resolveReactiveAgentsHome } from "@reactive-agents/core";
import {
  LOCK_TIMEOUT_MS,
  ProviderKeyStoreError,
  createStoreFileExclusive,
  ensureStoreDir,
  fail,
  readStoreFile,
  withStoreLock,
  writeStoreFileAtomic,
  type Result,
} from "./provider-key-store-io.js";

export { ProviderKeyStoreError } from "./provider-key-store-io.js";

/** File holding the 32-byte AES key. */
export const SECRET_KEY_FILE = "secret.key";
/** File holding the sealed keys. */
export const PROVIDER_KEYS_FILE = "provider-keys.json";
/** Env var that overrides {@link defaultProviderKeysDir}. */
export const PROVIDER_KEYS_DIR_ENV = "REACTIVE_AGENTS_KEYS_DIR";

const ID_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,127}$/i;
/** GCM sizes the store seals with; an entry with any other IV or tag length is refused. */
const IV_BYTES = 12;
const TAG_BYTES = 16;
/**
 * Shapes of an API key typed where an id belongs (`rax keys set sk-ant-...`): a known key
 * prefix followed by a long body, or a long unbroken alphanumeric run. Such an id is refused
 * and never echoed, so the key is neither stored in clear as an id nor printed in an error.
 */
const SECRET_SHAPED_ID =
  /^(?:sk|pk|rk|gsk|xai|ghp|gho|ghs|github_pat|tvly|hf|r8|nvapi|AIza)[-_]?[A-Za-z0-9_-]{16,}|[A-Za-z0-9]{24,}/;

/** `<reactive-agents-home>/keys`, resolved dynamically at call time via {@link resolveReactiveAgentsHome}. */
export function defaultProviderKeysDir(
  env?: Readonly<Record<string, string | undefined>>,
): string {
  return join(resolveReactiveAgentsHome(env), "keys");
}

/**
 * The directory a store built without `dir` uses: `REACTIVE_AGENTS_KEYS_DIR` when set and
 * non-blank, else {@link defaultProviderKeysDir} (which honors `REACTIVE_AGENTS_HOME`).
 */
export function resolveProviderKeysDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = env[PROVIDER_KEYS_DIR_ENV]?.trim();
  return override !== undefined && override.length > 0 ? override : defaultProviderKeysDir(env);
}

/** `••••` plus the last 4 characters (all bullets for keys shorter than 12). */
export function maskKey(key: string): string {
  return key.length >= 12 ? `••••${key.slice(-4)}` : "••••";
}

/** Replace every occurrence of `secret` in `text` with its mask. */
export function redactKey(text: string, secret: string | undefined): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join(maskKey(secret));
}

/** One stored entry as the store reports it. Never carries a key. */
export interface StoredKeyStatus {
  /** Entry id: a provider name (`anthropic`) or a namespaced id (`websearch-tavily`). */
  readonly id: string;
  /** The key, masked, or null when none is stored or it cannot be decrypted. */
  readonly stored: {
    readonly masked: string;
    readonly updatedAt: number;
    /** The saved "use stored key over env" choice (Cortex Settings). Kept, not applied by default. */
    readonly preferStored: boolean;
  } | null;
  /** An entry exists but cannot be decrypted (secret key replaced, file edited, entry moved). */
  readonly unreadable: boolean;
}

/** Options for {@link openProviderKeyStore}. */
export interface ProviderKeyStoreOptions {
  /** Store directory. Default: {@link resolveProviderKeysDir} of `env`. */
  readonly dir?: string;
  /** Environment read for `REACTIVE_AGENTS_KEYS_DIR` (default `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Clock for `updatedAt` (tests). */
  readonly now?: () => number;
  /** How long a write waits for another writer's lock before failing (default 5000 ms). */
  readonly lockTimeoutMs?: number;
}

/** File-backed, encrypted per-user key store. No method returns a key. */
export interface ProviderKeyStore {
  /** Directory holding `secret.key` and `provider-keys.json`. */
  readonly dir: string;
  /** Status of every stored entry. */
  readonly list: () => Either.Either<readonly StoredKeyStatus[], ProviderKeyStoreError>;
  /** Status of one id (`stored: null` when none is stored). */
  readonly status: (id: string) => Either.Either<StoredKeyStatus, ProviderKeyStoreError>;
  /** Save (or replace) the key under `id`. `preferStored` defaults to the current choice, else false. */
  readonly set: (id: string, apiKey: string, preferStored?: boolean) => Either.Either<StoredKeyStatus, ProviderKeyStoreError>;
  /** Change the saved "use stored key over env" choice of an existing entry. */
  readonly setPreferStored: (id: string, preferStored: boolean) => Either.Either<StoredKeyStatus, ProviderKeyStoreError>;
  /** Remove the key under `id` (no-op when none is stored). */
  readonly remove: (id: string) => Either.Either<StoredKeyStatus, ProviderKeyStoreError>;
}

interface SealedEntry {
  readonly iv: string;
  readonly tag: string;
  readonly data: string;
  /** First 8 hex chars of sha256(secret key): which key sealed the entry. */
  readonly kid: string;
  readonly updatedAt: number;
  readonly preferStored: boolean;
}

interface KeysFile {
  readonly v: 1;
  readonly keys: Readonly<Record<string, SealedEntry>>;
}

const messageOf = (e: unknown): string =>
  typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : String(e);

const kidOf = (key: Buffer): string => createHash("sha256").update(key).digest("hex").slice(0, 8);

/** Validate an id. A secret-shaped id is refused even when it matches the pattern, and is never echoed. */
const checkId = (id: string): Result<string> => {
  if (SECRET_SHAPED_ID.test(id)) {
    return fail("invalid-id", `invalid key id: it looks like an API key (not echoed); ids are names such as "anthropic"`);
  }
  return ID_PATTERN.test(id) ? Either.right(id) : fail("invalid-id", `invalid key id ${JSON.stringify(id.slice(0, 40))}`);
};

function isKeysFile(v: unknown): v is KeysFile {
  if (typeof v !== "object" || v === null || !("v" in v) || !("keys" in v)) return false;
  if (v.v !== 1 || typeof v.keys !== "object" || v.keys === null) return false;
  return Object.values(v.keys).every((e: unknown) => {
    if (typeof e !== "object" || e === null) return false;
    const s: Record<string, unknown> = { ...e };
    return (
      typeof s.iv === "string" &&
      typeof s.tag === "string" &&
      typeof s.data === "string" &&
      typeof s.kid === "string" &&
      typeof s.updatedAt === "number" &&
      typeof s.preferStored === "boolean"
    );
  });
}

/**
 * Read the AES key; with `create`, make it (0600, exclusive, fsynced) when absent.
 * The caller has checked the dir ({@link ensureStoreDir}).
 */
function secretKey(dir: string, create: boolean): Result<Buffer> {
  return Either.gen(function* () {
    let key = yield* readStoreFile(join(dir, SECRET_KEY_FILE));
    if (key === undefined) {
      if (!create) return yield* fail<never>("not-found", "no secret key yet");
      // false: another writer created it first; read theirs.
      yield* createStoreFileExclusive(dir, SECRET_KEY_FILE, randomBytes(32));
      key = yield* readStoreFile(join(dir, SECRET_KEY_FILE));
      if (key === undefined) return yield* fail<never>("io", `${SECRET_KEY_FILE} vanished after it was created`);
    }
    if (key.length !== 32) {
      return yield* fail<never>("corrupt", `${SECRET_KEY_FILE} is not a 32-byte key; stored keys cannot be read`);
    }
    return key;
  });
}

function readKeys(dir: string): Result<KeysFile> {
  return Either.gen(function* () {
    const empty: KeysFile = { v: 1, keys: {} };
    if (!(yield* ensureStoreDir(dir, false))) return empty;
    const raw = yield* readStoreFile(join(dir, PROVIDER_KEYS_FILE));
    if (raw === undefined) return empty;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch (e) {
      return yield* fail<never>("corrupt", `cannot read ${PROVIDER_KEYS_FILE}: ${messageOf(e)}`);
    }
    if (!isKeysFile(parsed)) return yield* fail<never>("corrupt", `${PROVIDER_KEYS_FILE} is not a provider keys file`);
    return parsed;
  });
}

function writeKeys(dir: string, file: KeysFile): Result<void> {
  return writeStoreFileAtomic(dir, PROVIDER_KEYS_FILE, JSON.stringify(file, null, 2));
}

/**
 * Read-modify-write of the keys file under the store lock: `body` gets a fresh read taken
 * while the lock is held, so a concurrent writer's entry is never overwritten. With `create`
 * the dir is made when absent; without it an absent dir means "nothing stored" and `body`
 * runs on an empty file with no lock (there is nothing to write over).
 */
function mutate<A>(dir: string, create: boolean, lockTimeoutMs: number, body: (file: KeysFile) => Result<A>): Result<A> {
  return Either.flatMap(ensureStoreDir(dir, create), (exists) =>
    exists ? withStoreLock(dir, lockTimeoutMs, () => Either.flatMap(readKeys(dir), body)) : body({ v: 1, keys: {} }),
  );
}

function seal(id: string, plain: string, secret: Buffer, preferStored: boolean, now: number): SealedEntry {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", secret, iv);
  cipher.setAAD(Buffer.from(id, "utf8"));
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
    kid: kidOf(secret),
    updatedAt: now,
    preferStored,
  };
}

function open(dir: string, id: string, entry: SealedEntry): string | undefined {
  const secret = secretKey(dir, false);
  if (Either.isLeft(secret) || entry.kid !== kidOf(secret.right)) return undefined;
  const iv = Buffer.from(entry.iv, "base64");
  const tag = Buffer.from(entry.tag, "base64");
  // A short tag would let GCM accept a forgery checked against fewer bytes; refuse any other size.
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", secret.right, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(id, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(entry.data, "base64")), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

function statusOf(dir: string, id: string, file: KeysFile): StoredKeyStatus {
  const entry = file.keys[id];
  const plain = entry ? open(dir, id, entry) : undefined;
  return {
    id,
    stored: entry && plain !== undefined
      ? { masked: maskKey(plain), updatedAt: entry.updatedAt, preferStored: entry.preferStored }
      : null,
    unreadable: entry !== undefined && plain === undefined,
  };
}

/**
 * Open the per-user key store (no I/O until a method runs).
 *
 * @example
 * ```ts
 * const store = openProviderKeyStore();          // ~/.reactive-agents/keys
 * store.set("anthropic", "sk-ant-...");          // Either<StoredKeyStatus, ProviderKeyStoreError>
 * ```
 */
export function openProviderKeyStore(opts: ProviderKeyStoreOptions = {}): ProviderKeyStore {
  const dir = opts.dir ?? resolveProviderKeysDir(opts.env);
  const now = opts.now ?? Date.now;
  const lockTimeoutMs = opts.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
  const status = (id: string): Result<StoredKeyStatus> =>
    Either.flatMap(checkId(id), () => Either.map(readKeys(dir), (file) => statusOf(dir, id, file)));
  return {
    dir,
    list: () => Either.map(readKeys(dir), (file) => Object.keys(file.keys).map((id) => statusOf(dir, id, file))),
    status,
    set: (id, apiKey, preferStored) =>
      Either.gen(function* () {
        yield* checkId(id);
        const key = apiKey.trim();
        if (!key) return yield* fail<never>("empty-key", "API key is empty");
        yield* mutate(dir, true, lockTimeoutMs, (file) =>
          Either.gen(function* () {
            const secret = yield* secretKey(dir, true);
            const entry = seal(id, key, secret, preferStored ?? file.keys[id]?.preferStored ?? false, now());
            yield* writeKeys(dir, { v: 1, keys: { ...file.keys, [id]: entry } });
          }),
        );
        return yield* status(id);
      }),
    setPreferStored: (id, preferStored) =>
      Either.gen(function* () {
        yield* checkId(id);
        yield* mutate(dir, false, lockTimeoutMs, (file) => {
          const entry = file.keys[id];
          if (!entry) return fail<void>("not-found", `no stored key for "${id}"`);
          return writeKeys(dir, { v: 1, keys: { ...file.keys, [id]: { ...entry, preferStored } } });
        });
        return yield* status(id);
      }),
    remove: (id) =>
      Either.gen(function* () {
        yield* checkId(id);
        yield* mutate(dir, false, lockTimeoutMs, (file) => {
          if (!file.keys[id]) return Either.right(undefined);
          const { [id]: _removed, ...rest } = file.keys;
          return writeKeys(dir, { v: 1, keys: rest });
        });
        return yield* status(id);
      }),
  };
}

/**
 * The decrypted key under `id` plus the entry's saved choice, or why there is none.
 * INTERNAL: not exported from the package; `resolveProviderKey` is its sole caller.
 */
export function revealStoredKey(
  store: ProviderKeyStore,
  id: string,
): Result<{ readonly key: string; readonly preferStored: boolean } | { readonly key: undefined; readonly unreadable: boolean }> {
  return Either.gen(function* () {
    yield* checkId(id);
    const file = yield* readKeys(store.dir);
    const entry = file.keys[id];
    if (!entry) return { key: undefined, unreadable: false };
    const key = open(store.dir, id, entry);
    return key === undefined ? { key: undefined, unreadable: true } : { key, preferStored: entry.preferStored };
  });
}
