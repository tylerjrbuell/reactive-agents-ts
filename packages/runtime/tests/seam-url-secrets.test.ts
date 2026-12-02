// Run: bun test packages/runtime/tests/seam-url-secrets.test.ts --timeout 20000
//
// Seam pin for builder/url-secrets.ts (the one URL secret rule) and its export
// call sites, plus `validateAdditionalRoots` (builder/withers/additional-roots.ts).
//
// A key can sit in a URL PATH as well as in userinfo or the query string: an MCP
// server at `https://host/v1/sk-.../mcp`, a webhook with a token segment. Every
// config export must keep each of these out: `toConfig()` (MCP endpoints),
// `agentConfigToSource`, and the Agent Spec agent file (`agentConfigToAgentSpec`).
// The redacted URL comes back on import from the env reference, and an unset one
// is listed in `missingSecrets`. A plain resource URL (a UUID path) is not touched.
//
// RED-ON-CUT (verified by temporary mutation):
// - `inspect()` in url-secrets.ts ignoring `secretSegments` (the pre-fix rule:
//   userinfo and query only): the path-key and webhook cells fail on every
//   export path (7 cells).
// - `secretSegments` without the strong-word rule (`afterStrongWord`), or with
//   it reset after one segment: the fail-closed cell fails (`/hooks/abc/def`
//   keeps a segment). Without the final-transport exemption: the same cell
//   fails (`/token/abc/mcp` loses `mcp`).
// - `auth` added to STRONG_CREDENTIAL_SEGMENT: `/auth/callback` is redacted and
//   two cells fail.
// - `isOpaque` without the word-like exemption: the Notion UUID is redacted and
//   6 cells fail.
// - config-source.ts `printCall` not checking a positional string arg with
//   `urlHasCredentials` (`withRemoteAgent(name, url)` printed the URL raw, query
//   and userinfo too): the agentConfigToSource cell fails.
// - `scrub()` rebuilding the path from the parsed `segments` instead of the
//   caller's `written` spelling: `{{a}}` comes back as `%7B%7Ba%7D%7D` and the
//   template-placeholder cell fails (Cortex report, 2026-12-01).
// - `validateAdditionalRoots` always reporting the value as not an array: both
//   issues cells fail.
import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import {
  ReactiveAgents,
  agentConfigFromAgentSpec,
  agentConfigToAgentSpec,
  agentConfigToSource,
  redactUrlSecrets,
  validateAdditionalRoots,
  type AgentConfig,
} from "../src/index.js";
import { resolveAdditionalRoots } from "../src/builder/withers/additional-roots.js";
import { stripUrlCredentials } from "../src/builder/url-secrets.js";

/** One planted value per kind. None is used anywhere but its URL. */
const PATH_KEY = "sk-urlpath7f3aZZ";
const WEBHOOK_TOKEN = "aBcD3fGh1jKlMn0pQrStUvWx";
const QUERY_TOKEN = "qTok7f3aSecret";
const USER_PASSWORD = "uPw7f3aSecret";
const PLANTED = [PATH_KEY, WEBHOOK_TOKEN, QUERY_TOKEN, USER_PASSWORD] as const;

const PATH_KEY_URL = `https://mcp.example/v1/${PATH_KEY}/mcp`;
const WEBHOOK_URL = `https://hooks.example.com/services/T0A1B2C3D/B0A1B2C3D/${WEBHOOK_TOKEN}`;
const QUERY_URL = `https://q.example/mcp?token=${QUERY_TOKEN}&team=core`;
const USERINFO_URL = `https://agent:${USER_PASSWORD}@u.example/mcp`;
const NOTION_URL = "https://api.notion.com/v1/pages/59833787-2cf9-4fdf-8782-e53db20768a5";

const MCP_SERVERS = [
  { name: "pathkey", transport: "streamable-http", endpoint: PATH_KEY_URL },
  { name: "query", transport: "streamable-http", endpoint: QUERY_URL },
  { name: "userinfo", transport: "streamable-http", endpoint: USERINFO_URL },
  { name: "notion", transport: "streamable-http", endpoint: NOTION_URL },
] as const;

const CONFIG: AgentConfig = {
  name: "urls",
  agentId: "urls",
  provider: "anthropic",
  mcpServers: MCP_SERVERS.map((s) => ({ ...s })),
  agentTools: [{ name: "hook", remoteUrl: WEBHOOK_URL }],
};

const ENV: Record<string, string> = {
  MCP_PATHKEY_ENDPOINT: PATH_KEY_URL,
  MCP_QUERY_ENDPOINT: QUERY_URL,
  MCP_USERINFO_ENDPOINT: USERINFO_URL,
  AGENTTOOLS_HOOK_REMOTEURL: WEBHOOK_URL,
};

const leaks = (text: string): string[] => PLANTED.filter((s) => text.includes(s) || text.includes(encodeURIComponent(s)));

const load = (doc: unknown, env: Record<string, string>) => Effect.runSync(agentConfigFromAgentSpec(JSON.parse(JSON.stringify(doc)), { env }));

describe("redactUrlSecrets: the rule", () => {
  it("replaces a key-prefixed path segment, a webhook token segment and a credential query value; drops userinfo", () => {
    expect(redactUrlSecrets(PATH_KEY_URL)).toEqual({ value: "https://mcp.example/v1/[redacted]/mcp", redacted: true });
    expect(redactUrlSecrets(WEBHOOK_URL)).toEqual({ value: "https://hooks.example.com/services/T0A1B2C3D/B0A1B2C3D/[redacted]", redacted: true });
    expect(redactUrlSecrets(QUERY_URL)).toEqual({ value: "https://q.example/mcp?token=[redacted]&team=core", redacted: true });
    expect(redactUrlSecrets(USERINFO_URL)).toEqual({ value: "https://u.example/mcp", redacted: true });
  });

  it("redacts every segment after a credential word that is not a plain word", () => {
    expect(redactUrlSecrets("https://example.com/webhook/0123456789abcdef0123456789abcdef").value).toBe("https://example.com/webhook/[redacted]");
    expect(redactUrlSecrets("https://example.com/auth/callback").redacted).toBe(false);
  });

  it("fails closed: every segment after a strong credential word is redacted, bar a final transport name", () => {
    expect(redactUrlSecrets("https://host/api/token/abcdef/sse").value).toBe("https://host/api/token/[redacted]/sse");
    expect(redactUrlSecrets("https://host/v1/token/abc/mcp").value).toBe("https://host/v1/token/[redacted]/mcp");
    // A webhook id and an all-lower-case token: both segments go.
    expect(redactUrlSecrets("https://host/hooks/abc/def").value).toBe("https://host/hooks/[redacted]/[redacted]");
    expect(redactUrlSecrets("https://host/hooks/1234567/lowercasetoken").value).toBe("https://host/hooks/[redacted]/[redacted]");
    // A credential word that ends the path has nothing after it.
    expect(redactUrlSecrets("https://host/oauth/token")).toEqual({ value: "https://host/oauth/token", redacted: false });
    // `auth` is ambiguous: a plain word after it is an ordinary route.
    expect(redactUrlSecrets("https://host/auth/callback")).toEqual({ value: "https://host/auth/callback", redacted: false });
    expect(redactUrlSecrets(NOTION_URL)).toEqual({ value: NOTION_URL, redacted: false });
  });

  it("keeps resource paths: UUIDs, hex ids, commit SHAs, dated slugs, CamelCase names", () => {
    for (const url of [
      NOTION_URL,
      "https://www.notion.so/My-Page-Title-598337872cf94fdf8782e53db20768a5",
      "https://github.com/org/repo/commit/0123456789abcdef0123456789abcdef01234567",
      "https://docs.example.com/blog/release-notes-2024-01-15",
      "https://example.com/v1/MyVeryLongCamelCaseName",
      "http://localhost:11434",
      "not a url sk-abc12345",
    ]) {
      expect(redactUrlSecrets(url)).toEqual({ value: url, redacted: false });
    }
  });

  it("writes a caller's placeholder unencoded", () => {
    expect(redactUrlSecrets(QUERY_URL, { placeholder: "{{secret.URL}}" }).value).toBe("https://q.example/mcp?token={{secret.URL}}&team=core");
    expect(redactUrlSecrets(PATH_KEY_URL, { placeholder: "{{secret.URL}}" }).value).toBe("https://mcp.example/v1/{{secret.URL}}/mcp");
  });

  it("keeps {{name}} template placeholders in the input byte-identical", () => {
    expect(redactUrlSecrets("https://h/{{a}}/key/abc")).toEqual({ value: "https://h/{{a}}/key/[redacted]", redacted: true });
    expect(redactUrlSecrets("https://h/{{a}}/v1?token=t0k&team={{team}}")).toEqual({
      value: "https://h/{{a}}/v1?token=[redacted]&team={{team}}",
      redacted: true,
    });
    expect(stripUrlCredentials("https://h/{{a}}/key/abc")).toBe("https://h/{{a}}/key/[redacted]");
    // Kept as written: only the path's own spelling is reused, never a rewrite the parser made.
    expect(redactUrlSecrets("https://h/{{a}}/%7Bb%7D/key/abc").value).toBe("https://h/{{a}}/%7Bb%7D/key/[redacted]");
  });
});

describe("every export path keeps URL secrets out", () => {
  it("toConfig(): MCP endpoints carry no path, query or userinfo secret", () => {
    const config = ReactiveAgents.create().withName("urls").withProvider("test").withMCP(MCP_SERVERS.map((s) => ({ ...s }))).toConfig();
    const text = JSON.stringify(config);
    expect(leaks(text)).toEqual([]);
    expect(config.mcpServers?.map((s) => s.endpoint)).toEqual([
      "https://mcp.example/v1/[redacted]/mcp",
      "https://q.example/mcp?team=core",
      "https://u.example/mcp",
      NOTION_URL,
    ]);
    // Exporting a toConfig() result names each one as a reference.
    const source = agentConfigToSource(config);
    expect(leaks(source)).toEqual([]);
    expect(source).toContain("process.env.MCP_PATHKEY_ENDPOINT");
  });

  it("agentConfigToSource: each secret URL is an env reference, the resource URL stays literal", () => {
    const source = agentConfigToSource(CONFIG);
    expect(leaks(source)).toEqual([]);
    for (const name of Object.keys(ENV)) expect(source).toContain(`process.env.${name}`);
    expect(source).toContain(NOTION_URL);
  });

  it("agentConfigToAgentSpec: no secret in the file; standard urls are readable and redacted", () => {
    const doc = agentConfigToAgentSpec(CONFIG, { llmUrl: `https://proxy.example/v1/${PATH_KEY}` });
    expect(leaks(JSON.stringify(doc))).toEqual([]);
    expect(doc.toolboxes?.map((b) => b.client_transport.url)).toEqual([
      "https://mcp.example/v1/[redacted]/mcp",
      "https://q.example/mcp?team=core",
      "https://u.example/mcp",
      NOTION_URL,
    ]);
    expect(doc.llm_config.url).toBe("https://proxy.example/v1/[redacted]");
  });

  it("agent file import: unset references are listed in missingSecrets; set ones restore the URLs exactly", () => {
    const llmUrl = `https://proxy.example/v1/${PATH_KEY}`;
    const doc = agentConfigToAgentSpec(CONFIG, { llmUrl });
    const without = load(doc, {});
    expect([...without.missingSecrets].sort()).toEqual([...Object.keys(ENV), "LLM_URL"].sort());
    const restored = load(doc, { ...ENV, LLM_URL: llmUrl });
    expect(restored.missingSecrets).toEqual([]);
    expect(restored.config).toEqual(CONFIG);
    expect(restored.llmUrl).toBe(llmUrl);
  });
});

describe("validateAdditionalRoots", () => {
  it("returns no issues for valid roots", () => {
    expect(validateAdditionalRoots([{ path: "~/docs" }, { path: "/data", access: "read-write" }, { path: "./rel", access: "read" }])).toEqual([]);
  });

  it("returns one typed issue per bad entry, without building", () => {
    const issues = validateAdditionalRoots([{ path: "/ok" }, "nope", { path: "" }, { path: "/data", access: "write" }, { path: "~bob/x" }]);
    expect(issues.map((i) => [i.reason, i.index, i.path])).toEqual([
      ["not-an-object", 1, undefined],
      ["missing-path", 2, undefined],
      ["bad-access", 3, "/data"],
      ["unsupported-tilde", 4, "~bob/x"],
    ]);
    expect(issues[2]?.message).toContain('"write"');
    expect(validateAdditionalRoots({ path: "/x" })).toEqual([{ reason: "not-an-array", message: "must be an array of roots." }]);
  });

  it("uses the same rules as .withTools({ additionalRoots })", () => {
    const bad = [{ path: "/data", access: "write" }];
    const resolved = resolveAdditionalRoots(bad);
    expect(resolved._tag).toBe("Left");
    expect(resolved._tag === "Left" ? resolved.left.message : "").toContain(validateAdditionalRoots(bad)[0]?.message ?? "<none>");
  });
});
