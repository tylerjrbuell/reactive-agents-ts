// The real Anthropic SDK, built with the helper's fetch, sends its requests to
// the fake proxy (GitHub #304: it ignored HTTPS_PROXY). No keys, no network:
// the proxy refuses every CONNECT, so nothing leaves 127.0.0.1.
//
// OpenAI is covered by proxy-provider-wiring.test.ts (constructor receives the
// proxy fetch). Its real SDK cannot be loaded here: other test files replace
// the "openai" module process-wide and do not restore it.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import Anthropic from "@anthropic-ai/sdk";
import { proxyFetch } from "../src/providers/proxy-fetch.js";

const connects: string[] = [];
const forwarded: string[] = [];
const direct: string[] = [];
let proxy: http.Server;
let proxyPort = 0;
let origin: http.Server;
let originPort = 0;

const reply = (res: http.ServerResponse) => {
  res.statusCode = 500;
  res.setHeader("content-type", "application/json");
  res.end("{}");
};

beforeAll(async () => {
  origin = http.createServer((req, res) => {
    direct.push(req.url ?? "");
    reply(res);
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", () => r()));
  originPort = (origin.address() as AddressInfo).port;
  proxy = http.createServer((req, res) => {
    forwarded.push(req.url ?? "");
    reply(res);
  });
  proxy.on("connect", (req, socket) => {
    connects.push(req.url ?? "");
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
  proxyPort = (proxy.address() as AddressInfo).port;
});
afterAll(() => {
  proxy.close();
  origin.close();
});

const env = () => ({ HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, HTTP_PROXY: `http://127.0.0.1:${proxyPort}` });
const ask = (client: Anthropic) =>
  client.messages
    .create({ model: "claude-opus-4-8", max_tokens: 1, messages: [{ role: "user", content: "hi" }] })
    .catch(() => undefined);

describe("the Anthropic SDK honours the proxy fetch", () => {
  it("an https endpoint is CONNECTed through the proxy", async () => {
    connects.length = 0;
    // localhost stands in for the vendor host: the suite's DNS guard forbids real lookups.
    await ask(new Anthropic({ apiKey: "k", maxRetries: 0, baseURL: "https://localhost:8443", fetch: proxyFetch(env()) }));
    expect(connects).toEqual(["localhost:8443"]);
  });

  it("an http endpoint is forwarded via the proxy", async () => {
    forwarded.length = 0;
    direct.length = 0;
    await ask(new Anthropic({ apiKey: "k", maxRetries: 0, baseURL: `http://127.0.0.1:${originPort}`, fetch: proxyFetch(env()) }));
    expect(forwarded).toEqual([`http://127.0.0.1:${originPort}/v1/messages`]);
    expect(direct).toEqual([]);
  });

  it("NO_PROXY keeps the request off the proxy", async () => {
    forwarded.length = 0;
    direct.length = 0;
    await ask(
      new Anthropic({
        apiKey: "k",
        maxRetries: 0,
        baseURL: `http://127.0.0.1:${originPort}`,
        fetch: proxyFetch({ ...env(), NO_PROXY: "127.0.0.1" }),
      }),
    );
    expect(forwarded).toEqual([]);
    expect(direct).toEqual(["/v1/messages"]);
  });
});
