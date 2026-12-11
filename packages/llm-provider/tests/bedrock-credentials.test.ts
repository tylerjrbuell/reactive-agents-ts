import { describe, it, expect } from "bun:test";
import {
  makeCredentialProvider,
  resolveAwsCredentials,
  resolveAwsRegion,
  type AwsEnvironment,
} from "../src/providers/bedrock-credentials.js";

type Call = { url: string; method?: string; headers?: Record<string, string> };

/** A fake environment: no real filesystem, no real network (never touches 169.254.x). */
const fakeEnv = (opts: {
  env?: Record<string, string>;
  files?: Record<string, string>;
  http?: Record<string, string>;
  now?: () => number;
}): { e: AwsEnvironment; calls: Call[] } => {
  const calls: Call[] = [];
  return {
    calls,
    e: {
      env: opts.env ?? {},
      readFile: (p) => opts.files?.[p],
      fetch: async (url, init) => {
        calls.push({ url, method: init.method, headers: init.headers });
        const body = opts.http?.[url];
        return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => body ?? "" };
      },
      now: opts.now ?? (() => 0),
      home: "/home/u",
    },
  };
};

const tempJson = (expiration: string, key = "ASIA1") =>
  JSON.stringify({ AccessKeyId: key, SecretAccessKey: "s", Token: "t", Expiration: expiration });

describe("AWS credential chain", () => {
  it("prefers environment variables, including the session token", async () => {
    const { e, calls } = fakeEnv({
      env: { AWS_ACCESS_KEY_ID: "AK", AWS_SECRET_ACCESS_KEY: "SK", AWS_SESSION_TOKEN: "TK" },
    });
    const r = await resolveAwsCredentials(e);
    expect(r).toEqual({ ok: true, credentials: { accessKeyId: "AK", secretAccessKey: "SK", sessionToken: "TK" } });
    expect(calls).toHaveLength(0);
  });

  it("reads the default profile from the shared credentials file", async () => {
    const { e } = fakeEnv({
      files: { "/home/u/.aws/credentials": "[default]\naws_access_key_id = AKP\naws_secret_access_key = SKP\n" },
    });
    const r = await resolveAwsCredentials(e);
    expect(r.ok && r.credentials.accessKeyId).toBe("AKP");
  });

  it("honours AWS_PROFILE and AWS_SHARED_CREDENTIALS_FILE", async () => {
    const { e } = fakeEnv({
      env: { AWS_PROFILE: "work", AWS_SHARED_CREDENTIALS_FILE: "/x/creds" },
      files: {
        "/x/creds":
          "[default]\naws_access_key_id=D\naws_secret_access_key=D\n[work]\naws_access_key_id=W\naws_secret_access_key=WS\naws_session_token=WT\n",
      },
    });
    const r = await resolveAwsCredentials(e);
    expect(r).toEqual({ ok: true, credentials: { accessKeyId: "W", secretAccessKey: "WS", sessionToken: "WT" } });
  });

  it("fails clearly for an explicit AWS_PROFILE that is missing", async () => {
    const { e } = fakeEnv({ env: { AWS_PROFILE: "ghost" } });
    const r = await resolveAwsCredentials(e);
    expect(!r.ok && r.message).toContain('"ghost"');
  });

  it("names SSO / credential_process / assumed-role profiles as unsupported", async () => {
    for (const [line, label] of [
      ["sso_start_url = https://x", "SSO"],
      ["credential_process = /bin/x", "credential_process"],
      ["role_arn = arn:aws:iam::1:role/r", "assumed-role"],
    ] as const) {
      const { e } = fakeEnv({ files: { "/home/u/.aws/config": `[default]\n${line}\n` } });
      const r = await resolveAwsCredentials(e);
      expect(!r.ok && r.message).toContain(label);
    }
  });

  it("uses ECS container credentials (relative URI) with the auth token", async () => {
    const { e, calls } = fakeEnv({
      env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc", AWS_CONTAINER_AUTHORIZATION_TOKEN: "tok" },
      http: { "http://169.254.170.2/v2/credentials/abc": tempJson("2030-01-01T00:00:00Z", "ECS") },
    });
    const r = await resolveAwsCredentials(e);
    expect(r.ok && r.credentials.accessKeyId).toBe("ECS");
    expect(calls[0]!.headers).toEqual({ Authorization: "tok" });
  });

  it("uses the EC2 instance role through IMDSv2 (token PUT, role GET, creds GET)", async () => {
    const base = "http://169.254.169.254/latest";
    const { e, calls } = fakeEnv({
      http: {
        [`${base}/api/token`]: "imds-token",
        [`${base}/meta-data/iam/security-credentials/`]: "my-role\n",
        [`${base}/meta-data/iam/security-credentials/my-role`]: tempJson("2030-01-01T00:00:00Z", "IMDS"),
      },
    });
    const r = await resolveAwsCredentials(e);
    expect(r.ok && r.credentials.accessKeyId).toBe("IMDS");
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[1]!.headers).toEqual({ "X-aws-ec2-metadata-token": "imds-token" });
  });

  it("skips IMDS when AWS_EC2_METADATA_DISABLED=true and fails with an actionable message", async () => {
    const { e, calls } = fakeEnv({ env: { AWS_EC2_METADATA_DISABLED: "true" } });
    const r = await resolveAwsCredentials(e);
    expect(calls).toHaveLength(0);
    expect(!r.ok && r.message).toContain("AWS_ACCESS_KEY_ID");
  });

  it("caches credentials and refreshes before expiry", async () => {
    let t = Date.parse("2030-01-01T00:00:00Z") - 3_600_000;
    const base = "http://169.254.169.254/latest";
    const sim = fakeEnv({
      http: {
        [`${base}/api/token`]: "t",
        [`${base}/meta-data/iam/security-credentials/`]: "r",
        [`${base}/meta-data/iam/security-credentials/r`]: tempJson("2030-01-01T00:00:00Z"),
      },
      now: () => t,
    });
    const get = makeCredentialProvider(sim.e);
    await get();
    const afterFirst = sim.calls.length;
    await get();
    expect(sim.calls.length).toBe(afterFirst); // cached
    t = Date.parse("2030-01-01T00:00:00Z") - 60_000; // inside the 5-minute skew
    await get();
    expect(sim.calls.length).toBeGreaterThan(afterFirst); // re-resolved
  });

  it("shares one in-flight resolution between concurrent callers", async () => {
    const sim = fakeEnv({
      env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/c" },
      http: { "http://169.254.170.2/c": tempJson("2030-01-01T00:00:00Z") },
    });
    const get = makeCredentialProvider(sim.e);
    await Promise.all([get(), get(), get()]);
    expect(sim.calls).toHaveLength(1);
  });
});

describe("AWS region", () => {
  it("orders AWS_REGION, AWS_DEFAULT_REGION, profile config, then undefined", () => {
    expect(resolveAwsRegion(fakeEnv({ env: { AWS_REGION: "eu-west-1", AWS_DEFAULT_REGION: "x" } }).e)).toBe("eu-west-1");
    expect(resolveAwsRegion(fakeEnv({ env: { AWS_DEFAULT_REGION: "us-west-2" } }).e)).toBe("us-west-2");
    const cfg = fakeEnv({
      env: { AWS_PROFILE: "work" },
      files: { "/home/u/.aws/config": "[profile work]\nregion = ap-southeast-2\n" },
    });
    expect(resolveAwsRegion(cfg.e)).toBe("ap-southeast-2");
    expect(resolveAwsRegion(fakeEnv({}).e)).toBeUndefined();
  });
});
