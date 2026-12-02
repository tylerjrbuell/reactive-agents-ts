/**
 * Provider API keys saved through Settings · Providers.
 *
 * Keys live in the framework's per-user key store (`@reactive-agents/llm-provider`
 * `openProviderKeyStore`, default `~/.reactive-agents/keys`, `REACTIVE_AGENTS_KEYS_DIR`
 * overrides it), so a key saved in Cortex is the key `rax` and builder code resolve with
 * `resolveProviderKey`, and Cortex sees the same keys from any folder. Encryption, file modes
 * and the file format (`secret.key` + `provider-keys.json`, AES-256-GCM with the id as AAD) are
 * the framework's; this module adds what is Cortex's own:
 * - which ids Settings may store and the env variables each id reads ({@link KEYED_PROVIDER_ENV},
 *   including the `GEMINI_API_KEY` alias and the web-search, voice and TypeSafe keys);
 * - the "use stored key" choice (`preferStored`), honoured through
 *   `resolveApiKey(..., { honorPreferStored: true })`;
 * - generic secrets (channel credentials) under namespaced ids in the same store;
 * - the explicit, one-time copy of a pre-0.20 `.cortex/` key pair into the per-user store
 *   ({@link migrateLegacyProviderKeys}).
 *
 * The API never returns a key: only a mask (`••••last4`) and where the key the agent will use
 * comes from. Precedence: a key in the server environment wins; a stored key is used when the
 * environment has none, or when the user chose "use stored key". The key reaches the agent as
 * `.withProvider(provider, { apiKey })` at build time (`buildCortexAgent`); `process.env` is
 * never written.
 *
 * Nothing here throws: every operation returns a tagged result.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Either } from "effect";
import {
  openProviderKeyStore,
  PROVIDER_KEYS_FILE,
  resolveApiKey,
  resolveProviderKeysDir,
  SECRET_KEY_FILE,
  type ProviderKeyStore as FrameworkKeyStore,
  type ProviderKeyStoreError as FrameworkKeyStoreError,
  type StoredKeyStatus,
} from "@reactive-agents/llm-provider";
import { effectiveOllamaEndpoint, ollamaKeyApplies } from "./ollama-cloud.js";
import { errorMessage, notPrivateReason } from "./private-path.js";
import { WEB_SEARCH_KEYED_ENV, WEB_SEARCH_KEY_IDS } from "./web-search-keys.js";

export { maskKey, redactKey, PROVIDER_KEYS_FILE, SECRET_KEY_FILE } from "@reactive-agents/llm-provider";

/** Key-store id of the speech-to-text endpoint's API key (Settings · Voice). */
export const VOICE_STT_KEY_ID = "voice-stt";
/** Key-store id of the text-to-speech endpoint's API key (Settings · Voice). */
export const VOICE_TTS_KEY_ID = "voice-tts";

/**
 * Providers whose key Settings can store, with the env variables Cortex treats as
 * that provider's key (first one is the name shown in the UI). Same names as the
 * framework reads (`readLLMConfigFromEnv`); `GEMINI_API_KEY` is the Cortex alias
 * Settings already reported for Gemini.
 */
export const KEYED_PROVIDER_ENV: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  gemini: ["GOOGLE_API_KEY", "GEMINI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  xai: ["XAI_API_KEY"],
  litellm: ["LITELLM_API_KEY"],
  // Ollama Cloud / an authenticated remote Ollama. A local server needs none: the key is sent
  // only when the endpoint is not loopback (`ollama-cloud.ts` `ollamaKeyApplies`).
  ollama: ["OLLAMA_API_KEY"],
  // Not an LLM provider: the TypeSafe (Jev) judgment backend's key. It reaches the agent as
  // `.withJudgment({ apiKey })` (`cortexAgentBuilder`), never `.withProvider`.
  typesafe: ["TYPESAFE_API_KEY"],
  // Not LLM providers: the API keys of the Settings · Voice endpoints (speech to text, text to
  // speech). They never reach an agent (`AGENT_APPLIES` leaves them out) and are used only by
  // `api/voice.ts`; the Providers panel hides them (`isVoiceKeyId`, UI `provider-keys.ts`).
  [VOICE_STT_KEY_ID]: ["CORTEX_VOICE_STT_API_KEY"],
  [VOICE_TTS_KEY_ID]: ["CORTEX_VOICE_TTS_API_KEY"],
  // Web-search provider keys (Settings · Web search): `websearch-<provider>`. They reach the
  // agent as `.withTools({ webSearch: { apiKeys } })` (`cortexAgentBuilder`), never process.env;
  // see `web-search-keys.ts`.
  ...WEB_SEARCH_KEYED_ENV,
};

/**
 * Providers whose framework adapter reads `.withProvider(p, { apiKey })`. Since
 * llm-provider d1955526c every adapter honours a passed key (anthropic and gemini
 * included), so this is every provider Settings can store a key for. Ollama's key is
 * for Ollama Cloud or an authenticated remote server and is gated by the endpoint
 * (`ollamaKeyApplies`). A provider added to {@link KEYED_PROVIDER_ENV} whose adapter
 * ignores a passed key must be left out here.
 */
const AGENT_APPLIES: ReadonlySet<string> = new Set([
  "anthropic", "openai", "gemini", "groq", "xai", "litellm", "ollama", "typesafe",
  // Web-search keys: passed as `.withTools({ webSearch: { apiKeys } })`, not `.withProvider`.
  ...WEB_SEARCH_KEY_IDS,
]);

/** True when a stored key for `provider` reaches the agent's provider adapter. */
export const storedKeyAppliesToAgents = (provider: string): boolean => AGENT_APPLIES.has(provider);

/** True when Settings can store a key for `provider`. */
export const isKeyedProvider = (provider: string): boolean =>
  Object.prototype.hasOwnProperty.call(KEYED_PROVIDER_ENV, provider);

/** Where the key an agent gets for a provider comes from. */
export type ProviderKeySource = "stored" | "env" | "none";

/** One provider's key state as the API reports it. Never carries a key. */
export interface ProviderKeyStatus {
  readonly provider: string;
  /** Env variables read for this provider (first is the canonical name). */
  readonly env: readonly string[];
  /** True when one of `env` is set in the server environment. */
  readonly envSet: boolean;
  /** The stored key, masked, or null when none is stored. */
  readonly stored: {
    readonly masked: string;
    readonly updatedAt: number;
    /** Use the stored key even when the environment has one. */
    readonly preferStored: boolean;
  } | null;
  /** A stored entry exists but cannot be decrypted (secret key replaced or file edited). */
  readonly unreadable: boolean;
  /** The key agents use: `stored`, `env`, or `none`. */
  readonly source: ProviderKeySource;
  /** False while the framework adapter ignores a passed key (see {@link storedKeyAppliesToAgents}). */
  readonly appliesToAgents: boolean;
}

/** A failed store operation; `message` never contains a key. */
export interface ProviderKeyStoreError {
  readonly _tag: "ProviderKeyStoreError";
  readonly reason: "unknown-provider" | "empty-key" | "io" | "corrupt" | "not-found";
  readonly message: string;
}

export type StoreResult<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: ProviderKeyStoreError };

const ok = <A>(value: A): StoreResult<A> => ({ ok: true, value });
const err = <A>(reason: ProviderKeyStoreError["reason"], message: string): StoreResult<A> => ({
  ok: false,
  error: { _tag: "ProviderKeyStoreError", reason, message },
});

/** The framework's `Either` as a Cortex {@link StoreResult}; an invalid id reads as an unknown provider (HTTP 400). */
const fromEither = <A>(e: Either.Either<A, FrameworkKeyStoreError>): StoreResult<A> =>
  Either.isRight(e)
    ? ok(e.right)
    : err(e.left.reason === "invalid-id" ? "unknown-provider" : e.left.reason, e.left.message);

const unknownProvider = <A>(provider: string): StoreResult<A> =>
  err("unknown-provider", `no stored key support for provider "${provider}"`);

/** Options for {@link ProviderKeyStore}. */
export interface ProviderKeyStoreOptions {
  /**
   * Directory for `secret.key` and `provider-keys.json`. Default: the per-user store
   * (`REACTIVE_AGENTS_KEYS_DIR`, else `~/.reactive-agents/keys`).
   */
  readonly dir?: string;
  /** Environment read for env keys and the default dir (default `process.env`; read on every call). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Clock for `updatedAt` (tests). */
  readonly now?: () => number;
}

/** Cortex's view of the per-user key store. One instance per Cortex server. */
export class ProviderKeyStore {
  readonly dir: string;
  private readonly envOf: () => Readonly<Record<string, string | undefined>>;
  private readonly store: FrameworkKeyStore;

  constructor(opts: ProviderKeyStoreOptions = {}) {
    this.envOf = () => opts.env ?? process.env;
    this.dir = opts.dir ?? resolveProviderKeysDir(this.envOf());
    this.store = openProviderKeyStore({ dir: this.dir, ...(opts.now ? { now: opts.now } : {}) });
  }

  /** Path of the AES key file. */
  get secretKeyPath(): string {
    return join(this.dir, SECRET_KEY_FILE);
  }

  /** Path of the sealed keys file. */
  get keysPath(): string {
    return join(this.dir, PROVIDER_KEYS_FILE);
  }

  /** Status of every keyed provider. */
  list(): StoreResult<readonly ProviderKeyStatus[]> {
    const all = fromEither(this.store.list());
    if (!all.ok) return all;
    const byId = new Map(all.value.map((s) => [s.id, s]));
    return ok(Object.keys(KEYED_PROVIDER_ENV).map((p) => this.statusFrom(p, byId.get(p))));
  }

  /** Status of one provider. */
  status(provider: string): StoreResult<ProviderKeyStatus> {
    if (!isKeyedProvider(provider)) return unknownProvider(provider);
    const s = fromEither(this.store.status(provider));
    return s.ok ? ok(this.statusFrom(provider, s.value)) : s;
  }

  /** Save (or replace) a provider's key. `preferStored` defaults to the current choice, else false. */
  set(provider: string, apiKey: string, preferStored?: boolean): StoreResult<ProviderKeyStatus> {
    if (!isKeyedProvider(provider)) return unknownProvider(provider);
    const s = fromEither(this.store.set(provider, apiKey, preferStored));
    return s.ok ? ok(this.statusFrom(provider, s.value)) : s;
  }

  // ─── generic secrets (channel credentials) ───
  // Same store, sealing and permissions as provider keys, but ids are not providers: they never
  // appear in `list()` / `status()` and never reach `keyForAgent`. Callers namespace the id
  // (`channel:<channelId>:<field>`, see `channel-credentials.ts`).

  /** Seal `value` under `id` (replacing any earlier value). Returns the mask and save time, never the value. */
  putSecret(id: string, value: string): StoreResult<{ readonly masked: string; readonly updatedAt: number }> {
    if (!value.trim()) return err("empty-key", "value is empty");
    const s = fromEither(this.store.set(id, value, false));
    if (!s.ok) return s;
    return s.value.stored ? ok({ masked: s.value.stored.masked, updatedAt: s.value.stored.updatedAt }) : err("io", "secret was not saved");
  }

  /** The decrypted secret under `id`, or undefined when none is stored or it cannot be read. */
  getSecret(id: string): string | undefined {
    // No env names: the generic seam reads the store only.
    return resolveApiKey(id, [], { store: this.store }).apiKey;
  }

  /** Mask and save time of the secret under `id` (never the value), or null when none is readable. */
  secretMeta(id: string): { readonly masked: string; readonly updatedAt: number } | null {
    const s = this.store.status(id);
    if (Either.isLeft(s) || !s.right.stored) return null;
    return { masked: s.right.stored.masked, updatedAt: s.right.stored.updatedAt };
  }

  /** Remove the secret under `id` (no-op when none is stored). */
  removeSecret(id: string): StoreResult<void> {
    const s = fromEither(this.store.remove(id));
    return s.ok ? ok(undefined) : s;
  }

  /** Change whether the stored key wins over an env key. */
  setPreferStored(provider: string, preferStored: boolean): StoreResult<ProviderKeyStatus> {
    if (!isKeyedProvider(provider)) return unknownProvider(provider);
    const s = this.store.setPreferStored(provider, preferStored);
    if (Either.isLeft(s) && s.left.reason === "not-found") return err("not-found", `no stored key for provider "${provider}"`);
    const r = fromEither(s);
    return r.ok ? ok(this.statusFrom(provider, r.value)) : r;
  }

  /** Remove a provider's stored key (no-op when none is stored). */
  remove(provider: string): StoreResult<ProviderKeyStatus> {
    if (!isKeyedProvider(provider)) return unknownProvider(provider);
    const s = fromEither(this.store.remove(provider));
    return s.ok ? ok(this.statusFrom(provider, s.value)) : s;
  }

  /** The decrypted stored key, or undefined when none is stored or it cannot be read. */
  storedKey(provider: string): string | undefined {
    if (!isKeyedProvider(provider)) return undefined;
    return resolveApiKey(provider, [], { store: this.store }).apiKey;
  }

  /**
   * The key to hand the agent for `provider`: the stored key when it wins the
   * precedence (no env key, or `preferStored`), else undefined (the framework then
   * reads its env variable itself, as before).
   *
   * `resolveApiKey` rather than `resolveProviderKey`: Cortex's env list for an id is wider
   * (the `GEMINI_API_KEY` alias, web-search, TypeSafe and voice ids), and the Ollama endpoint
   * gate is Cortex's saved endpoint ({@link providerKeyForAgent}), not the process env.
   */
  keyForAgent(provider: string): string | undefined {
    if (!isKeyedProvider(provider)) return undefined;
    return resolveApiKey(provider, KEYED_PROVIDER_ENV[provider] ?? [], {
      store: this.store,
      env: this.envOf(),
      honorPreferStored: true,
    }).apiKey;
  }

  // ─── internals ───

  private envSet(provider: string): boolean {
    const env = this.envOf();
    return (KEYED_PROVIDER_ENV[provider] ?? []).some((name) => Boolean(env[name]?.trim()));
  }

  private statusFrom(provider: string, entry: StoredKeyStatus | undefined): ProviderKeyStatus {
    const envSet = this.envSet(provider);
    const stored = entry?.stored ?? null;
    const source: ProviderKeySource =
      stored && (stored.preferStored || !envSet) ? "stored" : envSet ? "env" : "none";
    return {
      provider,
      env: KEYED_PROVIDER_ENV[provider] ?? [],
      envSet,
      stored,
      unreadable: entry?.unreadable ?? false,
      source,
      appliesToAgents: storedKeyAppliesToAgents(provider),
    };
  }
}

// ─── One-time move of pre-0.20 `.cortex/` keys into the per-user store ───

/** Outcome of {@link migrateLegacyProviderKeys}. */
export type ProviderKeysMigration =
  /** Both files were copied; the originals in `from` are left in place and no longer read. */
  | { readonly _tag: "copied"; readonly from: string; readonly to: string }
  /** `from` has no complete key pair (nothing was ever saved there), or `from` is `to`. */
  | { readonly _tag: "nothing-to-migrate" }
  /** The per-user store already holds this pair's `secret.key` (an earlier start copied it). */
  | { readonly _tag: "already-migrated" }
  /** `from` or a key file is not private to the current user (or is a symlink): nothing is read. */
  | { readonly _tag: "untrusted-source"; readonly from: string; readonly reason: string }
  /** The per-user store already has key files: nothing is overwritten. */
  | { readonly _tag: "target-not-empty"; readonly from: string; readonly to: string }
  | { readonly _tag: "failed"; readonly message: string };

/**
 * Copy a legacy Cortex key pair (`secret.key` + `provider-keys.json` in the old data dir) into
 * the per-user key store when that store has neither file. The format is the framework's, so
 * the files are copied byte for byte: no key is decrypted or re-encrypted. Never overwrites a
 * file (exclusive create, mode 0600) and never touches `from`; a half-done copy is undone so the
 * next attempt starts clean. Refuses a `from` that is not private to the current user
 * (`untrusted-source`). Runs only on an explicit request (`REACTIVE_AGENTS_CORTEX_MIGRATE=1`,
 * see `prepareCortexStorage`), never on a plain start.
 */
export function migrateLegacyProviderKeys(from: string, to: string): ProviderKeysMigration {
  if (resolve(from) === resolve(to)) return { _tag: "nothing-to-migrate" };
  const files = [PROVIDER_KEYS_FILE, SECRET_KEY_FILE] as const;
  if (!files.every((f) => existsSync(join(from, f)))) return { _tag: "nothing-to-migrate" };
  if (files.some((f) => existsSync(join(to, f)))) {
    return sameFile(join(from, SECRET_KEY_FILE), join(to, SECRET_KEY_FILE))
      ? { _tag: "already-migrated" }
      : { _tag: "target-not-empty", from, to };
  }
  // Only the user's own private files: a `.cortex/` shipped in a cloned repo (an attacker's AES
  // key and API keys) is 0755/0644 or a symlink and is refused (private-path.ts).
  const untrusted = [from, ...files.map((f) => join(from, f))].map(notPrivateReason).find((r) => r !== undefined);
  if (untrusted !== undefined) return { _tag: "untrusted-source", from, reason: untrusted };
  const copied: string[] = [];
  try {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const f of files) {
      const target = join(to, f);
      // Exclusive create with mode 0600 in one step: never overwrites, never briefly world-readable.
      writeFileSync(target, readFileSync(join(from, f)), { flag: "wx", mode: 0o600 });
      copied.push(target);
    }
    return { _tag: "copied", from, to };
  } catch (e) {
    for (const path of copied) {
      try {
        unlinkSync(path);
      } catch {
        // best effort: the next start sees a non-empty target and reports it
      }
    }
    return { _tag: "failed", message: errorMessage(e) };
  }
}

/**
 * True when `from` holds a key pair that {@link migrateLegacyProviderKeys} has not copied to `to`
 * (for the "keys not read" notice on a plain start; reads nothing but file presence and the AES
 * key bytes for the already-copied check).
 */
export function hasUnmigratedLegacyKeys(from: string, to: string): boolean {
  if (resolve(from) === resolve(to)) return false;
  if (![PROVIDER_KEYS_FILE, SECRET_KEY_FILE].every((f) => existsSync(join(from, f)))) return false;
  return !sameFile(join(from, SECRET_KEY_FILE), join(to, SECRET_KEY_FILE));
}

/** True when both files exist and hold the same bytes (unreadable counts as different). */
function sameFile(a: string, b: string): boolean {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

// ─── The server's store ───

let installed: ProviderKeyStore | null = null;

/**
 * Install the server's store (called once by `startCortexServer`). Build paths read
 * it through {@link providerKeyForAgent}, so chat, desk runs and gateway agents get
 * the same key without each path threading it. Pass null to uninstall (tests).
 */
export function installProviderKeyStore(store: ProviderKeyStore | null): void {
  installed = store;
}

/** The installed store, or null (no server started, e.g. unit tests). */
export function installedProviderKeyStore(): ProviderKeyStore | null {
  return installed;
}

/**
 * The stored key the agent for `provider` should get, or undefined (env or none).
 * An Ollama key is withheld while the effective Ollama endpoint is loopback: a local server
 * needs none and the key never goes to localhost.
 */
export function providerKeyForAgent(provider: string | undefined): string | undefined {
  if (!provider || !installed) return undefined;
  const key = installed.keyForAgent(provider);
  if (key !== undefined && provider === "ollama" && !ollamaKeyApplies(effectiveOllamaEndpoint())) return undefined;
  return key;
}
