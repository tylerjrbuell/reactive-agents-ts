/**
 * `rax keys set | list | remove`: manage the per-user provider key store
 * (`~/.reactive-agents/keys`, or `REACTIVE_AGENTS_KEYS_DIR`), the same store
 * Cortex Settings writes. `rax run`, `rax serve` and `rax playground` use a
 * stored key when the provider's env variable is not set.
 *
 * A key is never taken from argv (it would land in shell history and `ps`):
 * `set` reads it from piped stdin, else from a hidden terminal prompt. Output
 * shows masks only.
 */
import { Either } from "effect";
import {
  PROVIDER_KEY_ENV,
  isKeyedProvider,
  maskKey,
  openProviderKeyStore,
  type ProviderKeyStore,
  type StoredKeyStatus,
} from "@reactive-agents/llm-provider";
import { fail, info, success, warn } from "../ui.js";
import { EXIT_CODES, readAllStdin } from "../process-contract.js";

const KEYED_PROVIDERS = Object.keys(PROVIDER_KEY_ENV);

const HELP = `
  Usage: rax keys <set|list|remove> [provider]

  Manage your saved provider API keys (the store Cortex Settings uses).
  rax run, rax serve and rax playground use a saved key when the provider's
  env variable (e.g. ANTHROPIC_API_KEY) is not set; the env variable wins.

  Commands:
    set <provider>      Save a key: piped on stdin, else typed at a hidden prompt.
                        The key is never accepted as an argument (shell history).
    list                Show saved keys (masked), where each provider's key comes from
    remove <provider>   Delete a saved key

  Providers: ${KEYED_PROVIDERS.join(", ")}

  Environment:
    REACTIVE_AGENTS_KEYS_DIR   Store directory (default: ~/.reactive-agents/keys)

  Exit codes:
    0 done   1 the store could not be read or written   2 usage error

  Examples:
    rax keys set anthropic
    pbpaste | rax keys set openai
    rax keys list
`.trimEnd();

/** Where `rax keys` reads input and writes output; tests pass their own. */
export interface KeysIO {
  /** Environment (store dir override and env keys). Default `process.env`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The key to save: piped stdin, else a hidden prompt. */
  readonly readSecret: (prompt: string) => Promise<string>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

/** Read all of piped stdin, or prompt on the terminal without echoing the input. */
export async function readSecretFromStdin(prompt: string, stdin: NodeJS.ReadStream = process.stdin): Promise<string> {
  if (!stdin.isTTY) return readAllStdin(stdin);
  process.stderr.write(prompt);
  return new Promise<string>((resolve) => {
    let typed = "";
    const done = (value: string): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      resolve(value.trim());
    };
    const onData = (data: Buffer): void => {
      for (const ch of data.toString("utf8")) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return done(typed);
        if (ch === "\u0003") {
          // Ctrl-C: leave without saving.
          stdin.setRawMode(false);
          process.stderr.write("\n");
          process.exit(EXIT_CODES.sigint);
        }
        if (ch === "\u007f" || ch === "\b") typed = typed.slice(0, -1);
        else typed += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

const defaultIO = (): KeysIO => ({
  env: process.env,
  readSecret: (prompt) => readSecretFromStdin(prompt),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});

/**
 * An argument as it may be printed: a name such as "anthropic" or
 * "websearch-tavily" as is; anything that could be a key (long, mixed case,
 * digits runs, `_`, a key prefix) is never echoed. A key pasted into the
 * provider slot must not land on the terminal or in a log.
 */
export function shownId(arg: string): string {
  return looksLikeKey(arg) ? "(an argument that looks like a key; not shown)" : `"${arg}"`;
}

/** True unless `arg` reads as an id name: short, lowercase, no long digit run, no key prefix. */
function looksLikeKey(arg: string): boolean {
  return !/^[a-z][a-z0-9:._-]{0,39}$/.test(arg) || /\d{4}/.test(arg) || /^(sk|gsk|xai|pk|rk)-/.test(arg);
}

function formatDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

/** The env variable currently supplying `id`'s key, if any. */
function activeEnvName(id: string, env: KeysIO["env"]): string | undefined {
  if (!isKeyedProvider(id)) return undefined;
  return PROVIDER_KEY_ENV[id].find((name) => (env[name]?.trim() ?? "").length > 0);
}

/** One `list` row per keyed provider plus any other stored id (e.g. a Cortex web-search key). */
function listRows(statuses: readonly StoredKeyStatus[], env: KeysIO["env"]): string[] {
  const byId = new Map(statuses.map((s) => [s.id, s]));
  const ids = [...KEYED_PROVIDERS, ...statuses.map((s) => s.id).filter((id) => !isKeyedProvider(id))];
  const header = ["PROVIDER", "SAVED KEY", "IN USE", "UPDATED"];
  const rows = ids.map((id) => {
    const s = byId.get(id);
    const envName = activeEnvName(id, env);
    const saved = s?.stored ? s.stored.masked : s?.unreadable ? "unreadable" : "-";
    const inUse = envName ? `env ${envName}` : s?.stored ? "saved key" : "none";
    const updated = s?.stored ? formatDate(s.stored.updatedAt) : "-";
    return [id, saved, inUse, updated];
  });
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  return [header, ...rows].map((r) => `  ${r.map((c, i) => c.padEnd(widths[i]!)).join("  ")}`.trimEnd());
}

/**
 * Run `rax keys`. Returns the exit code; the caller exits with it.
 *
 * @param argv - Arguments after `keys`.
 * @param io - Input/output; default the real process.
 */
export async function runKeys(argv: readonly string[], io: KeysIO = defaultIO()): Promise<number> {
  const [sub, id, ...extra] = argv;
  if (sub === undefined || sub === "--help" || sub === "-h" || argv.includes("--help") || argv.includes("-h")) {
    if (sub === undefined) {
      io.err(HELP);
      return EXIT_CODES.usage;
    }
    io.out(HELP);
    return EXIT_CODES.completed;
  }
  const usage = (message: string): number => {
    io.err(fail(message));
    io.err(info("Run `rax keys --help` for usage."));
    return EXIT_CODES.usage;
  };
  const storeFailed = (message: string): number => {
    io.err(fail(message));
    return EXIT_CODES.failed;
  };
  const store: ProviderKeyStore = openProviderKeyStore({ env: io.env });

  switch (sub) {
    case "list": {
      if (id !== undefined) return usage(`rax keys list takes no arguments (got ${shownId(id)}).`);
      const listed = store.list();
      if (Either.isLeft(listed)) return storeFailed(listed.left.message);
      for (const line of listRows(listed.right, io.env)) io.out(line);
      io.out(info(`Store: ${store.dir}`));
      return EXIT_CODES.completed;
    }

    case "set": {
      if (id === undefined) return usage("rax keys set needs a provider, e.g. rax keys set anthropic.");
      if (extra.length > 0) {
        return usage(
          "rax keys set does not take the key as an argument (it would stay in your shell history). " +
            `Pipe it in or type it at the prompt: rax keys set ${isKeyedProvider(id) ? id : "<provider>"}`,
        );
      }
      // A failed id is never echoed: it may be a key pasted into the provider slot.
      if (!isKeyedProvider(id)) return usage(`Unknown provider (not shown). Valid: ${KEYED_PROVIDERS.join(", ")}`);
      const key = await io.readSecret(`Paste your ${id} API key (input hidden): `);
      if (key.length === 0) return usage(`No key given; nothing saved for ${id}.`);
      const saved = store.set(id, key);
      if (Either.isLeft(saved)) return storeFailed(saved.left.message);
      io.out(success(`Saved ${id} key ${saved.right.stored?.masked ?? maskKey(key)}`));
      const envName = activeEnvName(id, io.env);
      if (envName) io.out(warn(`${envName} is set in this shell and wins over the saved key.`));
      return EXIT_CODES.completed;
    }

    case "remove": {
      if (id === undefined) return usage("rax keys remove needs a provider, e.g. rax keys remove anthropic.");
      if (extra.length > 0) return usage(`rax keys remove takes one provider (got ${argv.length - 1} arguments).`);
      if (looksLikeKey(id)) return usage(`Invalid key id (not shown): ids are names such as "anthropic".`);
      const before = store.status(id);
      if (Either.isLeft(before)) {
        // A failed id is never echoed (the store's message for a non-key-shaped id quotes it).
        return before.left.reason === "invalid-id"
          ? usage(`Invalid key id (not shown): ids are names such as "anthropic".`)
          : storeFailed(before.left.message);
      }
      if (before.right.stored === null && !before.right.unreadable) {
        io.out(info(`No key saved for ${shownId(id)}; nothing to remove.`));
        return EXIT_CODES.completed;
      }
      const removed = store.remove(id);
      if (Either.isLeft(removed)) return storeFailed(removed.left.message);
      io.out(success(`Removed the saved ${id} key.`));
      return EXIT_CODES.completed;
    }

    default:
      return usage(`Unknown keys subcommand: ${shownId(sub)}`);
  }
}
