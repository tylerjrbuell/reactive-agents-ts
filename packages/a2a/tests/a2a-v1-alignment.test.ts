import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import {
  A2A_PROTOCOL_VERSION,
  A2AClient,
  A2AHttpServer,
  createA2AClient,
  createA2AHttpServer,
  createA2AServer,
  discoverAgent,
  generateAgentCard,
  signAgentCard,
  signAgentCardCompact,
  verifyAgentCard,
  verifyAgentCardCompact,
  type AgentCard,
} from "../src/index.js";

const es256 = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const es256Other = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const rs256 = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const ed25519 = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (stops.length > 0) {
    const fn = stops.pop();
    if (fn) await fn();
  }
});

const makeCard = (name = "v1-agent"): AgentCard =>
  generateAgentCard({
    name,
    url: "http://127.0.0.1:0",
    description: "A2A v1.0 test agent",
    skills: [{ id: "echo", name: "Echo", description: "Echoes input" }],
  });

const startHttpServer = async (options?: {
  card?: AgentCard;
  signingKey?: Parameters<typeof createA2AHttpServer>[3] extends infer O
    ? O extends { signingKey?: infer S }
      ? S
      : never
    : never;
  executor?: Parameters<typeof createA2AHttpServer>[1];
}): Promise<number> => {
  const card = options?.card ?? makeCard();
  const executor =
    options?.executor ??
    ((input: string) => Effect.succeed(`echo:${input}`));

  const layer = createA2AHttpServer(0, executor, undefined, {
    signingKey: options?.signingKey,
  }).pipe(Layer.provide(createA2AServer(card)));

  const handle = await Effect.runPromise(
    Effect.gen(function* () {
      const srv = yield* A2AHttpServer;
      const port = yield* srv.start();
      return { port, stop: () => Effect.runPromise(srv.stop()) };
    }).pipe(Effect.provide(layer)),
  );
  stops.push(handle.stop);
  return handle.port;
};

const rpc = async (port: number, method: string, params: unknown, id: number | string = 1) => {
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return res;
};

describe("A2A v1.0 alignment", () => {
  it("advertises protocolVersion 1.0.0", () => {
    expect(A2A_PROTOCOL_VERSION).toBe("1.0.0");
    expect(makeCard().protocolVersion).toBe("1.0.0");
  });

  it("serves /.well-known/agent-card.json alongside legacy discovery aliases", async () => {
    const port = await startHttpServer();

    for (const path of ["/.well-known/agent-card.json", "/.well-known/agent.json", "/agent/card"]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as AgentCard;
      expect(body.name).toBe("v1-agent");
      expect(body.protocolVersion).toBe("1.0.0");
    }
  });

  it("signs served Agent Cards on all discovery routes and agent/card RPC when signingKey is configured", async () => {
    const port = await startHttpServer({
      signingKey: { privateKey: es256.privateKey, alg: "ES256", kid: "server-k1" },
    });

    for (const path of ["/.well-known/agent-card.json", "/.well-known/agent.json", "/agent/card"]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      expect(res.status).toBe(200);
      const card = (await res.json()) as AgentCard;
      expect(card.signatures).toHaveLength(1);
      const verified = await Effect.runPromise(
        verifyAgentCard(card, {
          publicKeysByKid: { "server-k1": es256.publicKey },
          requireSignature: true,
        }),
      );
      expect(verified.name).toBe("v1-agent");
    }

    const rpcRes = await rpc(port, "agent/card", undefined, 42);
    const rpcBody = (await rpcRes.json()) as { result: AgentCard };
    expect(rpcBody.result.signatures).toHaveLength(1);
    const verifiedRpc = await Effect.runPromise(
      verifyAgentCard(rpcBody.result, {
        publicKeysByKid: { "server-k1": es256.publicKey },
        requireSignature: true,
      }),
    );
    expect(verifiedRpc.name).toBe("v1-agent");
  });

  it("handles SendMessage and SendStreamingMessage alongside tasks/get and tasks/cancel", async () => {
    const port = await startHttpServer();

    const sendRes = await rpc(port, "SendMessage", {
      message: { role: "user", parts: [{ kind: "text", text: "hi-v1" }] },
      configuration: { blocking: true },
    });
    const sendBody = (await sendRes.json()) as {
      result?: { id: string; status: { state: string }; artifacts?: Array<{ parts: Array<{ text?: string }> }> };
      error?: unknown;
    };
    expect(sendBody.error).toBeUndefined();
    expect(sendBody.result?.status.state).toBe("completed");
    expect(sendBody.result?.artifacts?.[0]?.parts[0]?.text).toBe("echo:hi-v1");

    const getRes = await rpc(port, "tasks/get", { id: sendBody.result!.id });
    const getBody = (await getRes.json()) as { result?: { id: string; status: { state: string } } };
    expect(getBody.result?.id).toBe(sendBody.result!.id);
    expect(getBody.result?.status.state).toBe("completed");

    const streamRes = await rpc(port, "SendStreamingMessage", {
      message: { role: "user", parts: [{ kind: "text", text: "stream-v1" }] },
    });
    expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await streamRes.text();
    expect(sseText).toContain("status-update");
    expect(sseText).toContain("echo:stream-v1");
  });

  it("rejects malformed SendMessage and SendStreamingMessage params with -32602", async () => {
    const port = await startHttpServer();

    for (const method of ["SendMessage", "SendStreamingMessage"]) {
      const res = await rpc(port, method, { message: { role: "user" } }, 9);
      const body = (await res.json()) as { id: number; error?: { code: number } };
      expect(body.id).toBe(9);
      expect(body.error?.code).toBe(-32602);
    }
  });

  it("keeps tasks/cancel working for an in-flight SendMessage task", async () => {
    const port = await startHttpServer({
      executor: () => Effect.never,
    });

    const sendRes = await rpc(port, "SendMessage", {
      message: { role: "user", parts: [{ kind: "text", text: "long" }] },
      configuration: { blocking: false },
    });
    const sendBody = (await sendRes.json()) as { result: { id: string; status: { state: string } } };
    expect(sendBody.result.id).toBeDefined();

    const cancelRes = await rpc(port, "tasks/cancel", { id: sendBody.result.id });
    const cancelBody = (await cancelRes.json()) as { result?: { status: { state: string } }; error?: unknown };
    expect(cancelBody.error).toBeUndefined();
    expect(cancelBody.result?.status.state).toBe("canceled");
  });

  it("discovers /.well-known/agent-card.json first, then falls back to legacy paths", async () => {
    const makeMockServer = (servedPath: string, card: AgentCard) => {
      const srv = Bun.serve({
        port: 0,
        fetch: (req) => {
          const url = new URL(req.url);
          if (url.pathname === servedPath) return Response.json(card);
          return new Response("Not Found", { status: 404 });
        },
      });
      stops.push(() => srv.stop(true));
      return `http://127.0.0.1:${srv.port}`;
    };

    const v1Url = makeMockServer("/.well-known/agent-card.json", makeCard("from-v1"));
    const legacyUrl = makeMockServer("/.well-known/agent.json", makeCard("from-legacy"));
    const fallbackUrl = makeMockServer("/agent/card", makeCard("from-fallback"));

    expect((await Effect.runPromise(discoverAgent(v1Url))).name).toBe("from-v1");
    expect((await Effect.runPromise(discoverAgent(legacyUrl))).name).toBe("from-legacy");
    expect((await Effect.runPromise(discoverAgent(fallbackUrl))).name).toBe("from-fallback");
  });

  it("verifies discovered Agent Cards when signatureVerification is configured", async () => {
    const unsignedPort = await startHttpServer();
    const signedPort = await startHttpServer({
      signingKey: { privateKey: ed25519.privateKey, alg: "EdDSA", kid: "ed-1" },
    });

    const ok = await Effect.runPromise(
      discoverAgent(`http://127.0.0.1:${signedPort}`, {
        signatureVerification: { publicKeysByKid: { "ed-1": ed25519.publicKey }, requireSignature: true },
      }),
    );
    expect(ok.name).toBe("v1-agent");

    const missingErr = await Effect.runPromise(
      discoverAgent(`http://127.0.0.1:${unsignedPort}`, {
        signatureVerification: { publicKey: ed25519.publicKey, requireSignature: true },
      }).pipe(Effect.flip),
    );
    expect(missingErr._tag).toBe("DiscoveryError");
    expect(missingErr.message).toContain("signature verification failed");

    const wrongKeyErr = await Effect.runPromise(
      discoverAgent(`http://127.0.0.1:${signedPort}`, {
        signatureVerification: { publicKey: es256Other.publicKey, requireSignature: true },
      }).pipe(Effect.flip),
    );
    expect(wrongKeyErr._tag).toBe("DiscoveryError");
  });

  it("uses SendMessage dialect on A2AClient when protocolVersion is 1.0.0", async () => {
    const methods: string[] = [];
    const mock = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/.well-known/agent-card.json") {
          return Response.json(makeCard("client-v1"));
        }
        const body = (await req.json()) as { id: string; method: string };
        methods.push(body.method);
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { id: "t-1", status: { state: "completed", timestamp: new Date().toISOString() } },
        });
      },
    });
    stops.push(() => mock.stop(true));

    const layer = createA2AClient({
      baseUrl: `http://127.0.0.1:${mock.port}`,
      protocolVersion: "1.0.0",
    });

    const result = await Effect.gen(function* () {
      const client = yield* A2AClient;
      const card = yield* client.getAgentCard(`http://127.0.0.1:${mock.port}`);
      const task = yield* client.sendMessage({
        message: { role: "user", parts: [{ kind: "text", text: "ping" }] },
      });
      return { card, task };
    }).pipe(Effect.provide(layer), Effect.runPromise);

    expect(result.card.name).toBe("client-v1");
    expect(result.task.id).toBe("t-1");
    expect(methods).toEqual(["SendMessage"]);
  });
});

describe("RFC 7515 AgentCard JWS signing & verification", () => {
  it("round-trips compact JWS for ES256 (IEEE P1363 64-byte), RS256, and EdDSA", async () => {
    const card = makeCard("jws-agent");

    const cases = [
      { alg: "ES256" as const, pair: es256, expectedSigBytes: 64 },
      { alg: "RS256" as const, pair: rs256, expectedSigBytes: 256 },
      { alg: "EdDSA" as const, pair: ed25519, expectedSigBytes: 64 },
    ];

    for (const c of cases) {
      const compact = await Effect.runPromise(
        signAgentCardCompact(card, { privateKey: c.pair.privateKey, alg: c.alg, kid: `${c.alg}-1` }),
      );
      const parts = compact.split(".");
      expect(parts).toHaveLength(3);
      expect(Buffer.from(parts[2]!, "base64url").byteLength).toBe(c.expectedSigBytes);

      const verified = await Effect.runPromise(
        verifyAgentCardCompact(compact, { publicKeysByKid: { [`${c.alg}-1`]: c.pair.publicKey } }),
      );
      expect(verified.name).toBe("jws-agent");
      expect(verified.protocolVersion).toBe("1.0.0");
    }
  });

  it("verifies signed AgentCard regardless of object key order", async () => {
    const card = makeCard("canonical-agent");
    const signed = await Effect.runPromise(
      signAgentCard(card, { privateKey: es256.privateKey, alg: "ES256", kid: "canon-1" }),
    );
    const reordered: AgentCard = {
      signatures: signed.signatures,
      defaultOutputModes: signed.defaultOutputModes,
      defaultInputModes: signed.defaultInputModes,
      capabilities: {
        pushNotifications: signed.capabilities.pushNotifications,
        streaming: signed.capabilities.streaming,
      },
      provider: {
        url: signed.provider.url,
        organization: signed.provider.organization,
      },
      url: signed.url,
      protocolVersion: signed.protocolVersion,
      version: signed.version,
      description: signed.description,
      skills: signed.skills,
      name: signed.name,
    };

    const verified = await Effect.runPromise(
      verifyAgentCard(reordered, {
        publicKeysByKid: { "canon-1": es256.publicKey },
        requireSignature: true,
      }),
    );
    expect(verified.name).toBe("canonical-agent");
  });

  it("fails with SignatureVerificationError on tampered payload, wrong/unknown key, malformed JWS, unsupported alg, and missing signature", async () => {
    const card = makeCard("secure-agent");
    const signed = await Effect.runPromise(
      signAgentCard(card, { privateKey: es256.privateKey, alg: "ES256", kid: "k1" }),
    );

    const tampered: AgentCard = { ...signed, name: "evil-agent" };
    const tamperedErr = await Effect.runPromise(
      verifyAgentCard(tampered, { publicKeysByKid: { k1: es256.publicKey } }).pipe(Effect.flip),
    );
    expect(tamperedErr._tag).toBe("SignatureVerificationError");
    expect(tamperedErr.reason).toBe("invalid_signature");

    const wrongKeyErr = await Effect.runPromise(
      verifyAgentCard(signed, { publicKey: es256Other.publicKey }).pipe(Effect.flip),
    );
    expect(wrongKeyErr._tag).toBe("SignatureVerificationError");
    expect(wrongKeyErr.reason).toBe("invalid_signature");

    const unknownKidErr = await Effect.runPromise(
      verifyAgentCard(signed, { publicKeysByKid: { other: es256.publicKey } }).pipe(Effect.flip),
    );
    expect(unknownKidErr._tag).toBe("SignatureVerificationError");
    expect(unknownKidErr.reason).toBe("key_not_found");

    const malformedErr = await Effect.runPromise(
      verifyAgentCardCompact("not-a-valid-jws", { publicKey: es256.publicKey }).pipe(Effect.flip),
    );
    expect(malformedErr._tag).toBe("SignatureVerificationError");
    expect(malformedErr.reason).toBe("malformed_jws");

    const disallowedAlgErr = await Effect.runPromise(
      verifyAgentCard(signed, {
        publicKeysByKid: { k1: es256.publicKey },
        allowedAlgs: ["EdDSA"],
      }).pipe(Effect.flip),
    );
    expect(disallowedAlgErr._tag).toBe("SignatureVerificationError");
    expect(disallowedAlgErr.reason).toBe("unsupported_alg");

    const missingErr = await Effect.runPromise(
      verifyAgentCard(card, { publicKey: es256.publicKey, requireSignature: true }).pipe(Effect.flip),
    );
    expect(missingErr._tag).toBe("SignatureVerificationError");
    expect(missingErr.reason).toBe("missing_signature");

    // Unsigned card passes when requireSignature is omitted/false
    const optionalResult = await Effect.runPromise(
      verifyAgentCard(card, { publicKey: es256.publicKey }),
    );
    expect(optionalResult.name).toBe("secure-agent");
  });
});
