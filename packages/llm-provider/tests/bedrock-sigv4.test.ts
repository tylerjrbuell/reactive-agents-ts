import { describe, it, expect } from "bun:test";
import { canonicalRequest, signRequest } from "../src/providers/bedrock-sigv4.js";

// AWS Signature Version 4 test suite, "get-vanilla" vector (public, from the
// AWS SigV4 documentation test suite).
const SUITE_CREDS = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};
const SUITE_TIME = new Date("2015-08-30T12:36:00Z");

describe("SigV4 signing", () => {
  it("matches the AWS test-suite get-vanilla signature", () => {
    const signed = signRequest({
      method: "GET",
      url: "https://example.amazonaws.com/",
      headers: {},
      body: "",
      region: "us-east-1",
      service: "service",
      credentials: SUITE_CREDS,
      now: SUITE_TIME,
    });
    expect(signed["x-amz-date"]).toBe("20150830T123600Z");
    expect(signed.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, " +
        "SignedHeaders=host;x-amz-date, " +
        "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });

  it("double-encodes the model id in the canonical path (':' -> %253A)", () => {
    const url = `https://bedrock-runtime.us-east-1.amazonaws.com/model/${encodeURIComponent("us.anthropic.claude-3-5-haiku-20241022-v1:0")}/invoke`;
    // The wire path carries a single-encoded %3A ...
    expect(new URL(url).pathname).toContain("%3A0");
    const canon = canonicalRequest({
      method: "POST",
      url,
      headers: { host: "bedrock-runtime.us-east-1.amazonaws.com", "x-amz-date": "20260101T000000Z" },
      body: "{}",
    });
    // ... and the canonical request encodes it again.
    expect(canon.split("\n")[1]).toBe(
      "/model/us.anthropic.claude-3-5-haiku-20241022-v1%253A0/invoke",
    );
  });

  it("signs the session token header when credentials carry one", () => {
    const signed = signRequest({
      method: "POST",
      url: "https://bedrock-runtime.us-west-2.amazonaws.com/model/m/invoke",
      headers: { "content-type": "application/json" },
      body: "{}",
      region: "us-west-2",
      service: "bedrock",
      credentials: { ...SUITE_CREDS, sessionToken: "TOKEN" },
      now: SUITE_TIME,
    });
    expect(signed["x-amz-security-token"]).toBe("TOKEN");
    expect(signed.authorization).toContain("SignedHeaders=content-type;host;x-amz-date;x-amz-security-token");
  });

  it("is deterministic and changes with the body", () => {
    const base = {
      method: "POST",
      url: "https://bedrock-runtime.us-east-1.amazonaws.com/model/m/invoke",
      headers: {},
      region: "us-east-1",
      service: "bedrock",
      credentials: SUITE_CREDS,
      now: SUITE_TIME,
    } as const;
    const a = signRequest({ ...base, body: "{\"a\":1}" }).authorization;
    expect(signRequest({ ...base, body: "{\"a\":1}" }).authorization).toBe(a);
    expect(signRequest({ ...base, body: "{\"a\":2}" }).authorization).not.toBe(a);
  });
});
