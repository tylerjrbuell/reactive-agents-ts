import { createHash, createHmac } from "node:crypto";

// AWS Signature Version 4, hand-rolled on node:crypto (no AWS SDK dependency).
// Scope: signing one JSON request for a non-S3 service (Bedrock Runtime).

/** Long-lived or temporary AWS credentials. */
export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** Present for temporary credentials (STS, instance role, container role). */
  readonly sessionToken?: string;
}

/** What {@link canonicalRequest} needs: the request as it goes on the wire. */
export interface CanonicalInput {
  readonly method: string;
  /** Full request URL; its path is taken as already single-encoded (the wire form). */
  readonly url: string;
  /** Headers to sign; names are matched case-insensitively. Must include `host` and `x-amz-date`. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const sha256Hex = (data: string): string => createHash("sha256").update(data, "utf8").digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data, "utf8").digest();

/** RFC 3986 percent-encoding (unreserved characters stay; `!'()*` are encoded too). */
const rfc3986 = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Canonical query string: names and values percent-decoded then re-encoded,
 * sorted by name then value.
 */
const canonicalQuery = (url: URL): string =>
  [...url.searchParams.entries()]
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

const lowerHeaders = (headers: Readonly<Record<string, string>>): Array<readonly [string, string]> =>
  Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, " ")] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

/**
 * The SigV4 canonical request string.
 *
 * Non-S3 services percent-encode each path segment a SECOND time in the
 * canonical form: a model id `...-v1:0` travels as `%3A` on the wire and signs
 * as `%253A`. Getting this wrong yields `InvalidSignatureException` for every
 * Bedrock model id that contains a colon (or any other reserved character).
 */
export const canonicalRequest = (input: CanonicalInput): string => {
  const url = new URL(input.url);
  const path = url.pathname.split("/").map(rfc3986).join("/");
  const headers = lowerHeaders(input.headers);
  return [
    input.method.toUpperCase(),
    path,
    canonicalQuery(url),
    ...headers.map(([k, v]) => `${k}:${v}`),
    "",
    headers.map(([k]) => k).join(";"),
    sha256Hex(input.body),
  ].join("\n");
};

/** Inputs to {@link signRequest}. */
export interface SignInput {
  readonly method: string;
  readonly url: string;
  /** Extra headers to send and sign (`content-type`, `accept`, ...). `host` and `x-amz-date` are added. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly region: string;
  /** SigV4 service name (`bedrock` for Bedrock Runtime). */
  readonly service: string;
  readonly credentials: AwsCredentials;
  /** Signing time; injectable for deterministic tests. */
  readonly now: Date;
}

/**
 * Sign a request. Returns every header to send, lower-cased, including
 * `host`, `x-amz-date`, `x-amz-security-token` (temporary credentials only)
 * and `authorization`.
 *
 * @param input - the request and signing context
 * @returns the complete header set to put on the wire
 */
export const signRequest = (input: SignInput): Record<string, string> => {
  const amzDate = input.now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const url = new URL(input.url);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers)) headers[k.toLowerCase()] = v;
  headers.host = url.host;
  headers["x-amz-date"] = amzDate;
  if (input.credentials.sessionToken !== undefined) {
    headers["x-amz-security-token"] = input.credentials.sessionToken;
  }

  const canonical = canonicalRequest({ method: input.method, url: input.url, headers, body: input.body });
  const signedHeaders = lowerHeaders(headers).map(([k]) => k).join(";");
  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");

  const kDate = hmac(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, input.service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
};
