import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AwsCredentials } from "./bedrock-sigv4.js";

// AWS credential chain for the Bedrock adapter, without the AWS SDK.
//
// Order (the SDK's own): environment -> shared credentials/config profile ->
// ECS/container credentials -> EC2 instance role (IMDSv2).
//
// Not supported, and named in the error instead of silently skipped: SSO
// (`sso_*`), `credential_process`, and assumed-role profiles (`role_arn` /
// `source_profile`). Those need an SDK; for them export short-lived keys
// (`aws configure export-credentials --format env`) or use a Bedrock API key
// (`AWS_BEARER_TOKEN_BEDROCK`).

/** Credentials plus the instant (epoch ms) they stop being valid, when temporary. */
export interface ResolvedAwsCredentials extends AwsCredentials {
  readonly expiresAt?: number;
}

/** A resolved credential, or the reason none could be found. */
export type CredentialResult =
  | { readonly ok: true; readonly credentials: ResolvedAwsCredentials }
  | { readonly ok: false; readonly message: string };

/** Minimal HTTP response the chain reads (a `fetch` Response satisfies it). */
export interface HttpResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
}

/** Everything the chain touches in the outside world; every member is injectable. */
export interface AwsEnvironment {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** File contents, or `undefined` when the file is missing/unreadable. */
  readonly readFile: (path: string) => string | undefined;
  readonly fetch: (
    url: string,
    init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
  ) => Promise<HttpResponseLike>;
  readonly now: () => number;
  readonly home: string;
}

/** The real environment. */
export const systemAwsEnvironment = (): AwsEnvironment => ({
  env: process.env,
  readFile: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
  home: homedir(),
});

/** Milliseconds a metadata endpoint gets before the chain gives up (laptops have none). */
const METADATA_TIMEOUT_MS = 1_000;
/** Refresh this long before a temporary credential expires. */
const REFRESH_SKEW_MS = 5 * 60_000;

type IniFile = Readonly<Record<string, Readonly<Record<string, string>>>>;

const parseIni = (text: string | undefined): IniFile => {
  const out: Record<string, Record<string, string>> = {};
  let section: Record<string, string> | undefined;
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header !== null) {
      section = out[header[1]!.trim()] = out[header[1]!.trim()] ?? {};
      continue;
    }
    const eq = line.indexOf("=");
    if (section !== undefined && eq > 0) section[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
};

const credentialsPath = (e: AwsEnvironment): string =>
  e.env.AWS_SHARED_CREDENTIALS_FILE ?? join(e.home, ".aws", "credentials");
const configPath = (e: AwsEnvironment): string => e.env.AWS_CONFIG_FILE ?? join(e.home, ".aws", "config");
const profileName = (e: AwsEnvironment): string => e.env.AWS_PROFILE ?? e.env.AWS_DEFAULT_PROFILE ?? "default";

/**
 * The AWS region: `AWS_REGION`, then `AWS_DEFAULT_REGION`, then the active
 * profile's `region` in the shared config file. There is no default: Bedrock
 * models and prices are regional, and a silent `us-east-1` would bill and send
 * data to a region the user never chose.
 */
export const resolveAwsRegion = (e: AwsEnvironment): string | undefined => {
  const fromEnv = e.env.AWS_REGION ?? e.env.AWS_DEFAULT_REGION;
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const name = profileName(e);
  const config = parseIni(e.readFile(configPath(e)));
  return (config[name === "default" ? "default" : `profile ${name}`] ?? {}).region;
};

const UNSUPPORTED_KEYS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^sso_/, "SSO"],
  [/^credential_process$/, "credential_process"],
  [/^(role_arn|source_profile|web_identity_token_file)$/, "assumed-role / web-identity"],
];

const unsupportedFeature = (profile: Readonly<Record<string, string>>): string | undefined => {
  for (const key of Object.keys(profile)) {
    for (const [re, label] of UNSUPPORTED_KEYS) if (re.test(key)) return label;
  }
  return undefined;
};

const fromEnvVars = (e: AwsEnvironment): ResolvedAwsCredentials | undefined => {
  const accessKeyId = e.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = e.env.AWS_SECRET_ACCESS_KEY;
  if (accessKeyId === undefined || accessKeyId === "" || secretAccessKey === undefined || secretAccessKey === "") {
    return undefined;
  }
  const sessionToken = e.env.AWS_SESSION_TOKEN;
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
};

const fromProfile = (e: AwsEnvironment): CredentialResult | undefined => {
  const name = profileName(e);
  const explicit = e.env.AWS_PROFILE !== undefined || e.env.AWS_DEFAULT_PROFILE !== undefined;
  const credentials = parseIni(e.readFile(credentialsPath(e)))[name];
  const config = parseIni(e.readFile(configPath(e)))[name === "default" ? "default" : `profile ${name}`];
  const merged = { ...(config ?? {}), ...(credentials ?? {}) };
  const unsupported = unsupportedFeature(merged);
  const accessKeyId = merged.aws_access_key_id;
  const secretAccessKey = merged.aws_secret_access_key;
  if (accessKeyId !== undefined && secretAccessKey !== undefined) {
    const sessionToken = merged.aws_session_token;
    return { ok: true, credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) } };
  }
  if (unsupported !== undefined) {
    return {
      ok: false,
      message:
        `AWS profile "${name}" uses ${unsupported}, which the bedrock provider does not resolve itself. ` +
        `Export short-lived keys (aws configure export-credentials --format env) or set AWS_BEARER_TOKEN_BEDROCK.`,
    };
  }
  if (explicit) {
    return { ok: false, message: `AWS profile "${name}" (AWS_PROFILE) has no aws_access_key_id/aws_secret_access_key.` };
  }
  return undefined;
};

type TemporaryCredentialJson = {
  AccessKeyId?: string;
  SecretAccessKey?: string;
  Token?: string;
  Expiration?: string;
};

const parseTemporary = (body: string): ResolvedAwsCredentials | undefined => {
  let json: TemporaryCredentialJson;
  try {
    json = JSON.parse(body) as TemporaryCredentialJson;
  } catch {
    return undefined;
  }
  if (typeof json.AccessKeyId !== "string" || typeof json.SecretAccessKey !== "string") return undefined;
  const expires = json.Expiration === undefined ? Number.NaN : Date.parse(json.Expiration);
  return {
    accessKeyId: json.AccessKeyId,
    secretAccessKey: json.SecretAccessKey,
    ...(json.Token ? { sessionToken: json.Token } : {}),
    ...(Number.isFinite(expires) ? { expiresAt: expires } : {}),
  };
};

/** Fetch with a hard timeout; any network failure is `undefined`. */
const quickGet = async (
  e: AwsEnvironment,
  url: string,
  init: { method?: string; headers?: Record<string, string> } = {},
): Promise<string | undefined> => {
  try {
    const res = await e.fetch(url, { ...init, signal: AbortSignal.timeout(METADATA_TIMEOUT_MS) });
    return res.ok ? await res.text() : undefined;
  } catch {
    return undefined;
  }
};

const fromContainer = async (e: AwsEnvironment): Promise<ResolvedAwsCredentials | undefined> => {
  const relative = e.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  const full = e.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  const url = relative ? `http://169.254.170.2${relative}` : full;
  if (url === undefined || url === "") return undefined;
  const tokenFile = e.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE;
  const token = (tokenFile ? e.readFile(tokenFile)?.trim() : undefined) ?? e.env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
  const body = await quickGet(e, url, token ? { headers: { Authorization: token } } : {});
  return body === undefined ? undefined : parseTemporary(body);
};

const fromInstanceRole = async (e: AwsEnvironment): Promise<ResolvedAwsCredentials | undefined> => {
  if (e.env.AWS_EC2_METADATA_DISABLED === "true") return undefined;
  const base = "http://169.254.169.254/latest";
  const token = await quickGet(e, `${base}/api/token`, {
    method: "PUT",
    headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
  });
  if (token === undefined) return undefined;
  const headers = { "X-aws-ec2-metadata-token": token };
  const role = (await quickGet(e, `${base}/meta-data/iam/security-credentials/`, { headers }))?.split("\n")[0]?.trim();
  if (role === undefined || role === "") return undefined;
  const body = await quickGet(e, `${base}/meta-data/iam/security-credentials/${role}`, { headers });
  return body === undefined ? undefined : parseTemporary(body);
};

const NO_CREDENTIALS_MESSAGE =
  "No AWS credentials found for the bedrock provider. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY " +
  "(plus AWS_SESSION_TOKEN for temporary keys), set AWS_PROFILE to a profile in ~/.aws/credentials, " +
  "run on a host with an ECS task role or EC2 instance role, or set AWS_BEARER_TOKEN_BEDROCK (a Bedrock API key).";

/**
 * Resolve credentials once, walking the chain in order. The first source that
 * yields credentials, or a stated failure, wins.
 *
 * @param e - the environment the chain reads (inject a fake in tests)
 */
export const resolveAwsCredentials = async (e: AwsEnvironment): Promise<CredentialResult> => {
  const fromEnv = fromEnvVars(e);
  if (fromEnv !== undefined) return { ok: true, credentials: fromEnv };
  const profile = fromProfile(e);
  if (profile !== undefined) return profile;
  const container = await fromContainer(e);
  if (container !== undefined) return { ok: true, credentials: container };
  const instance = await fromInstanceRole(e);
  if (instance !== undefined) return { ok: true, credentials: instance };
  return { ok: false, message: NO_CREDENTIALS_MESSAGE };
};

/**
 * A credential getter that caches the resolved credentials and re-resolves
 * five minutes before a temporary credential expires. Concurrent callers share
 * one in-flight resolution. Failures are not cached.
 *
 * @param e - the environment the chain reads
 */
export const makeCredentialProvider = (e: AwsEnvironment): (() => Promise<CredentialResult>) => {
  let cached: ResolvedAwsCredentials | undefined;
  let inflight: Promise<CredentialResult> | undefined;
  return () => {
    if (cached !== undefined && (cached.expiresAt === undefined || e.now() < cached.expiresAt - REFRESH_SKEW_MS)) {
      return Promise.resolve({ ok: true, credentials: cached });
    }
    inflight ??= resolveAwsCredentials(e)
      .then((result) => {
        cached = result.ok ? result.credentials : undefined;
        return result;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };
};
