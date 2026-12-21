/**
 * RFC 7515 compact JWS signing and verification for A2A Agent Cards.
 * Uses only `node:crypto` built-ins with no external dependencies.
 */
import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { Effect } from "effect";
import type { AgentCard, AgentCardSignature } from "./types.js";
import { SignatureVerificationError } from "./errors.js";

/** Supported JWS algorithms for Agent Card signing (RFC 7515 / RFC 8037). */
export type AgentCardJwsAlg = "ES256" | "RS256" | "EdDSA";

const SUPPORTED_ALGS: ReadonlyArray<AgentCardJwsAlg> = ["ES256", "RS256", "EdDSA"];

const isSupportedAlg = (alg: string): alg is AgentCardJwsAlg =>
  SUPPORTED_ALGS.includes(alg as AgentCardJwsAlg);

/** Options for signing an A2A Agent Card with JWS. */
export interface AgentCardSigningOptions {
  /** Private key as a PEM string, DER Buffer/Uint8Array, or Node `KeyObject`. */
  readonly privateKey: string | Uint8Array | KeyObject;
  /** JWS signing algorithm (`ES256`, `RS256`, or `EdDSA`). */
  readonly alg: AgentCardJwsAlg;
  /** Optional JWS Key ID (`kid`) placed in the protected header. */
  readonly kid?: string;
  /** Optional unprotected JWS header parameters attached to `AgentCardSignature.header`. */
  readonly header?: Readonly<Record<string, unknown>>;
}

/** Options for verifying JWS signatures on an A2A Agent Card. */
export interface AgentCardVerifyOptions {
  /** Single public key as a PEM string, DER Buffer/Uint8Array, or Node `KeyObject`. */
  readonly publicKey?: string | Uint8Array | KeyObject;
  /** Map of key ID (`kid`) to public key for multi-key / key-rotation verification. */
  readonly publicKeysByKid?: Readonly<Record<string, string | Uint8Array | KeyObject>>;
  /** Allowed JWS algorithms. Defaults to `["ES256", "RS256", "EdDSA"]`. */
  readonly allowedAlgs?: ReadonlyArray<AgentCardJwsAlg>;
  /** When `true`, cards with no `signatures` fail with `missing_signature`. Defaults to `false`. */
  readonly requireSignature?: boolean;
}

type KeyInput = string | Uint8Array | KeyObject;

const isKeyObject = (value: unknown): value is KeyObject =>
  typeof value === "object" &&
  value !== null &&
  "type" in value &&
  "asymmetricKeyType" in value &&
  typeof (value as KeyObject).export === "function";

const toBase64Url = (input: string | Uint8Array): string =>
  Buffer.from(input).toString("base64url");

const fromBase64Url = (input: string): Buffer =>
  Buffer.from(input, "base64url");

/** Canonical JSON value normalizer: sorts object keys recursively and omits `undefined` object entries. */
const canonicalizeValue = (value: unknown): unknown => {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  const sorted: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [key, entryValue] of entries) {
    if (entryValue !== undefined) {
      sorted[key] = canonicalizeValue(entryValue);
    }
  }
  return sorted;
};

/** Serializes a value as canonical JSON with deterministically sorted object keys. */
export const canonicalizeJson = (value: unknown): string =>
  JSON.stringify(canonicalizeValue(value));

const stripSignatures = (card: AgentCard): Omit<AgentCard, "signatures"> => {
  const { signatures: _ignored, ...unsigned } = card;
  return unsigned;
};

const errorMessage = (cause: unknown): string =>
  typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string"
    ? cause.message
    : String(cause);

const toPrivateKey = (input: KeyInput): Effect.Effect<KeyObject, SignatureVerificationError> => {
  if (isKeyObject(input)) {
    return Effect.succeed(input);
  }
  return Effect.try({
    try: () => createPrivateKey(typeof input === "string" ? input : Buffer.from(input)),
    catch: (cause) =>
      new SignatureVerificationError({
        reason: "invalid_key",
        message: `Invalid private key: ${errorMessage(cause)}`,
      }),
  });
};

const toPublicKey = (
  input: KeyInput,
  kid?: string,
): Effect.Effect<KeyObject, SignatureVerificationError> => {
  if (isKeyObject(input)) {
    return Effect.succeed(input);
  }
  return Effect.try({
    try: () => createPublicKey(typeof input === "string" ? input : Buffer.from(input)),
    catch: (cause) =>
      new SignatureVerificationError({
        reason: "invalid_key",
        kid,
        message: `Invalid public key: ${errorMessage(cause)}`,
      }),
  });
};

const signBytes = (
  alg: AgentCardJwsAlg,
  key: KeyObject,
  signingInput: Buffer,
): Effect.Effect<Buffer, SignatureVerificationError> =>
  Effect.try({
    try: () => {
      switch (alg) {
        case "ES256":
          // RFC 7515 §3.4 requires raw IEEE P1363 R||S format (64 bytes), not DER.
          return cryptoSign("sha256", signingInput, { key, dsaEncoding: "ieee-p1363" });
        case "RS256":
          return cryptoSign("RSA-SHA256", signingInput, key);
        case "EdDSA":
          return cryptoSign(null, signingInput, key);
      }
    },
    catch: (cause) =>
      new SignatureVerificationError({
        reason: "invalid_key",
        alg,
        message: `Failed to sign payload with ${alg}: ${errorMessage(cause)}`,
      }),
  });

const verifyBytes = (
  alg: AgentCardJwsAlg,
  key: KeyObject,
  signingInput: Buffer,
  signature: Buffer,
): Effect.Effect<boolean, SignatureVerificationError> =>
  Effect.try({
    try: () => {
      switch (alg) {
        case "ES256":
          return cryptoVerify("sha256", signingInput, { key, dsaEncoding: "ieee-p1363" }, signature);
        case "RS256":
          return cryptoVerify("RSA-SHA256", signingInput, key, signature);
        case "EdDSA":
          return cryptoVerify(null, signingInput, key, signature);
      }
    },
    catch: (cause) =>
      new SignatureVerificationError({
        reason: "invalid_signature",
        alg,
        message: `Signature verification error for ${alg}: ${errorMessage(cause)}`,
      }),
  });

interface ParsedProtectedHeader {
  readonly alg: AgentCardJwsAlg;
  readonly kid?: string;
}

const parseProtectedHeader = (
  protectedB64: string,
  allowedAlgs: ReadonlyArray<AgentCardJwsAlg>,
): Effect.Effect<ParsedProtectedHeader, SignatureVerificationError> =>
  Effect.gen(function* () {
    const raw = yield* Effect.try({
      try: () => fromBase64Url(protectedB64).toString("utf8"),
      catch: () =>
        new SignatureVerificationError({
          reason: "malformed_jws",
          message: "Failed to base64url-decode JWS protected header",
        }),
    });

    const parsed = yield* Effect.try({
      try: () => JSON.parse(raw) as unknown,
      catch: () =>
        new SignatureVerificationError({
          reason: "malformed_jws",
          message: "JWS protected header is not valid JSON",
        }),
    });

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return yield* Effect.fail(
        new SignatureVerificationError({
          reason: "malformed_jws",
          message: "JWS protected header must be a JSON object",
        }),
      );
    }

    const record = parsed as Record<string, unknown>;
    if (typeof record["alg"] !== "string" || record["alg"].length === 0) {
      return yield* Effect.fail(
        new SignatureVerificationError({
          reason: "malformed_jws",
          message: "JWS protected header is missing a valid string 'alg' field",
        }),
      );
    }

    const alg = record["alg"];
    if (!isSupportedAlg(alg) || !allowedAlgs.includes(alg)) {
      return yield* Effect.fail(
        new SignatureVerificationError({
          reason: "unsupported_alg",
          alg,
          message: `Unsupported or disallowed JWS algorithm: ${alg}`,
        }),
      );
    }

    const kid = typeof record["kid"] === "string" ? record["kid"] : undefined;
    return { alg, kid };
  });

const resolvePublicKey = (
  kid: string | undefined,
  options: AgentCardVerifyOptions,
): Effect.Effect<KeyObject, SignatureVerificationError> =>
  Effect.gen(function* () {
    if (kid !== undefined && options.publicKeysByKid) {
      const matched = Object.hasOwn(options.publicKeysByKid, kid)
        ? options.publicKeysByKid[kid]
        : undefined;
      if (matched !== undefined) {
        return yield* toPublicKey(matched, kid);
      }
      if (options.publicKey === undefined) {
        return yield* Effect.fail(
          new SignatureVerificationError({
            reason: "key_not_found",
            kid,
            message: `No public key configured for kid "${kid}"`,
          }),
        );
      }
    }

    if (options.publicKey !== undefined) {
      return yield* toPublicKey(options.publicKey, kid);
    }

    return yield* Effect.fail(
      new SignatureVerificationError({
        reason: "key_not_found",
        kid,
        message:
          kid !== undefined
            ? `No public key configured for kid "${kid}"`
            : "No public key configured for Agent Card verification",
      }),
    );
  });

const isValidAgentCardObject = (value: unknown): value is AgentCard => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj["name"] === "string" &&
    typeof obj["version"] === "string" &&
    typeof obj["url"] === "string" &&
    typeof obj["provider"] === "object" &&
    obj["provider"] !== null &&
    typeof obj["capabilities"] === "object" &&
    obj["capabilities"] !== null
  );
};

/**
 * Signs an A2A `AgentCard` (excluding any existing `signatures` field) and returns
 * an RFC 7515 compact JWS string (`<protected>.<payload>.<signature>`).
 */
export const signAgentCardCompact = (
  card: AgentCard,
  options: AgentCardSigningOptions,
): Effect.Effect<string, SignatureVerificationError> =>
  Effect.gen(function* () {
    if (!isSupportedAlg(options.alg)) {
      return yield* Effect.fail(
        new SignatureVerificationError({
          reason: "unsupported_alg",
          alg: String(options.alg),
          message: `Unsupported JWS algorithm: ${String(options.alg)}`,
        }),
      );
    }

    const privateKey = yield* toPrivateKey(options.privateKey);
    const headerObj: Record<string, unknown> = {
      alg: options.alg,
      ...(options.kid !== undefined ? { kid: options.kid } : {}),
    };

    const protectedB64 = toBase64Url(canonicalizeJson(headerObj));
    const payloadB64 = toBase64Url(canonicalizeJson(stripSignatures(card)));
    const signingInput = Buffer.from(`${protectedB64}.${payloadB64}`, "ascii");
    const signatureBytes = yield* signBytes(options.alg, privateKey, signingInput);
    const signatureB64 = toBase64Url(signatureBytes);

    return `${protectedB64}.${payloadB64}.${signatureB64}`;
  });

/**
 * Verifies an RFC 7515 compact JWS string containing an A2A `AgentCard` payload
 * and returns the decoded `AgentCard`.
 */
export const verifyAgentCardCompact = (
  jws: string,
  options: AgentCardVerifyOptions,
): Effect.Effect<AgentCard, SignatureVerificationError> =>
  Effect.gen(function* () {
    if (typeof jws !== "string" || jws.length === 0) {
      return yield* Effect.fail(
        new SignatureVerificationError({
          reason: "malformed_jws",
          message: "JWS must be a non-empty string",
        }),
      );
    }

    const parts = jws.split(".");
    if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
      return yield* Effect.fail(
        new SignatureVerificationError({
          reason: "malformed_jws",
          message: "Compact JWS must have exactly three non-empty dot-separated segments",
        }),
      );
    }

    const [protectedB64, payloadB64, signatureB64] = parts as [string, string, string];
    const allowedAlgs = options.allowedAlgs ?? SUPPORTED_ALGS;
    const header = yield* parseProtectedHeader(protectedB64, allowedAlgs);
    const publicKey = yield* resolvePublicKey(header.kid, options);

    const signingInput = Buffer.from(`${protectedB64}.${payloadB64}`, "ascii");
    const signatureBytes = fromBase64Url(signatureB64);
    const valid = yield* verifyBytes(header.alg, publicKey, signingInput, signatureBytes);
    if (!valid) {
      return yield* Effect.fail(
        new SignatureVerificationError({
          reason: "invalid_signature",
          alg: header.alg,
          kid: header.kid,
          message: "Agent Card JWS signature verification failed",
        }),
      );
    }

    const payloadJson = yield* Effect.try({
      try: () => JSON.parse(fromBase64Url(payloadB64).toString("utf8")) as unknown,
      catch: () =>
        new SignatureVerificationError({
          reason: "malformed_jws",
          message: "JWS payload is not valid JSON",
        }),
    });

    if (!isValidAgentCardObject(payloadJson)) {
      return yield* Effect.fail(
        new SignatureVerificationError({
          reason: "malformed_jws",
          message: "JWS payload does not represent a valid AgentCard",
        }),
      );
    }

    return payloadJson;
  });

/**
 * Signs an A2A `AgentCard` and returns a new `AgentCard` with the RFC 7515 detached
 * JWS signature appended to `signatures`.
 */
export const signAgentCard = (
  card: AgentCard,
  options: AgentCardSigningOptions,
): Effect.Effect<AgentCard, SignatureVerificationError> =>
  Effect.gen(function* () {
    const compact = yield* signAgentCardCompact(card, options);
    const [protectedB64, , signatureB64] = compact.split(".") as [string, string, string];
    const entry: AgentCardSignature = {
      protected: protectedB64,
      signature: signatureB64,
      ...(options.header !== undefined ? { header: { ...options.header } } : {}),
    };
    return {
      ...card,
      signatures: [...(card.signatures ?? []), entry],
    };
  });

/**
 * Verifies the detached JWS `signatures` attached to an A2A `AgentCard` against its
 * canonical JSON representation (excluding the `signatures` field).
 *
 * When the card has no `signatures`, succeeds unless `options.requireSignature` is `true`.
 * When one or more signatures are present, succeeds if at least one signature verifies
 * against a trusted key and allowed algorithm.
 */
export const verifyAgentCard = (
  card: AgentCard,
  options: AgentCardVerifyOptions,
): Effect.Effect<AgentCard, SignatureVerificationError> =>
  Effect.gen(function* () {
    const signatures = card.signatures;
    if (!signatures || signatures.length === 0) {
      if (options.requireSignature) {
        return yield* Effect.fail(
          new SignatureVerificationError({
            reason: "missing_signature",
            message: "Agent Card is missing required JWS signatures",
          }),
        );
      }
      return card;
    }

    const allowedAlgs = options.allowedAlgs ?? SUPPORTED_ALGS;
    const payloadB64 = toBase64Url(canonicalizeJson(stripSignatures(card)));

    let lastError: SignatureVerificationError | undefined;
    for (const entry of signatures) {
      if (
        typeof entry.protected !== "string" ||
        entry.protected.length === 0 ||
        typeof entry.signature !== "string" ||
        entry.signature.length === 0
      ) {
        lastError = new SignatureVerificationError({
          reason: "malformed_jws",
          message: "AgentCard signature entry must contain non-empty 'protected' and 'signature' fields",
        });
        continue;
      }

      const outcome = yield* Effect.either(
        Effect.gen(function* () {
          const header = yield* parseProtectedHeader(entry.protected, allowedAlgs);
          const publicKey = yield* resolvePublicKey(header.kid, options);
          const signingInput = Buffer.from(`${entry.protected}.${payloadB64}`, "ascii");
          const signatureBytes = fromBase64Url(entry.signature);
          const valid = yield* verifyBytes(header.alg, publicKey, signingInput, signatureBytes);
          if (!valid) {
            return yield* Effect.fail(
              new SignatureVerificationError({
                reason: "invalid_signature",
                alg: header.alg,
                kid: header.kid,
                message: "Agent Card signature verification failed",
              }),
            );
          }
          return true;
        }),
      );

      if (outcome._tag === "Right") {
        return card;
      }
      lastError = outcome.left;
    }

    return yield* Effect.fail(
      lastError ??
        new SignatureVerificationError({
          reason: "invalid_signature",
          message: "Agent Card signature verification failed",
        }),
    );
  });
