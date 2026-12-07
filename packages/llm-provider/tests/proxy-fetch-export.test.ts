// The proxy helpers are public so packages/tools can build proxy-aware fetches.
import { describe, expect, it } from "bun:test";
import * as index from "../src/index.js";
import * as helper from "../src/providers/proxy-fetch.js";

describe("llm-provider index exports the proxy helpers", () => {
  it("re-exports proxyFetch, providerFetch and resolveProxyFor from the helper", () => {
    expect(index.proxyFetch).toBe(helper.proxyFetch);
    expect(index.providerFetch).toBe(helper.providerFetch);
    expect(index.resolveProxyFor).toBe(helper.resolveProxyFor);
  });
});
