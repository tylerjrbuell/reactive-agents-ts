import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DOCS_MCP_CLAUDE_CODE_COMMAND,
  DOCS_MCP_CONFIG_JSON,
  DOCS_MCP_CURSOR_URL,
  DOCS_MCP_GUIDE_PATH,
  DOCS_MCP_PACKAGE,
  DOCS_MCP_PROMPT_TOOLS,
  DOCS_MCP_SERVER_NAME,
  DOCS_MCP_VSCODE_URL,
  docsMcpAgentPrompt,
} from "../src/agent-docs/docs-mcp";

const DOCS = resolve(import.meta.dir, "..");
const REPO = resolve(DOCS, "../..");
const read = (p: string) => readFileSync(resolve(DOCS, p), "utf8");

const SERVER = { command: "npx", args: ["-y", "@reactive-agents/docs-mcp"] };

describe("docs MCP install payloads", () => {
  it("names the published package and the scaffolded server name", () => {
    const pkg = JSON.parse(readFileSync(resolve(REPO, "packages/docs-mcp/package.json"), "utf8")) as { name: string };
    expect(DOCS_MCP_PACKAGE).toBe(pkg.name);
    expect(DOCS_MCP_SERVER_NAME).toBe("reactive-agents-docs");
  });

  it("Claude Code command matches the canonical guide text", () => {
    expect(DOCS_MCP_CLAUDE_CODE_COMMAND).toBe("claude mcp add reactive-agents-docs -- npx -y @reactive-agents/docs-mcp");
    expect(read("src/content/docs/guides/agent-skills.mdx")).toContain(DOCS_MCP_CLAUDE_CODE_COMMAND);
  });

  it("Cursor deeplink config is base64 of the raw server JSON", () => {
    const url = new URL(DOCS_MCP_CURSOR_URL);
    expect(`${url.protocol}//${url.host}${url.pathname}`).toBe("cursor://anysphere.cursor-deeplink/mcp/install");
    expect(url.searchParams.get("name")).toBe("reactive-agents-docs");
    const config = url.searchParams.get("config") ?? "";
    expect(atob(config)).toBe(JSON.stringify(SERVER));
    expect(JSON.parse(atob(config))).toEqual(SERVER);
  });

  it("VS Code link carries the URL-encoded named server JSON", () => {
    const prefix = "vscode:mcp/install?";
    expect(DOCS_MCP_VSCODE_URL.startsWith(prefix)).toBe(true);
    expect(JSON.parse(decodeURIComponent(DOCS_MCP_VSCODE_URL.slice(prefix.length)))).toEqual({
      name: "reactive-agents-docs",
      ...SERVER,
    });
  });

  it("MCP config JSON is the mcpServers snippet from the guide", () => {
    expect(JSON.parse(DOCS_MCP_CONFIG_JSON)).toEqual({ mcpServers: { "reactive-agents-docs": SERVER } });
  });

  it("the prompt names real docs-mcp tools, the page and the markdown fallback", () => {
    const server = readFileSync(resolve(REPO, "packages/docs-mcp/src/server.ts"), "utf8");
    for (const tool of DOCS_MCP_PROMPT_TOOLS) expect(server).toContain(`"${tool}"`);
    const prompt = docsMcpAgentPrompt("https://docs.reactiveagents.dev/guides/x/", "https://docs.reactiveagents.dev/guides/x.md");
    expect(prompt).toContain("search_docs, get_doc, get_skill, get_example");
    expect(prompt).toContain("Start from this page: https://docs.reactiveagents.dev/guides/x/?utm_source=docs-copy-page\n");
    expect(prompt).toContain("read https://docs.reactiveagents.dev/guides/x.md (page index: https://docs.reactiveagents.dev/llms.txt)");
    // one labelled link: the markdown twin and llms.txt stay bare (agents fetch those per link)
    expect(prompt.match(/utm_source=/g)).toHaveLength(1);
    expect(prompt).toContain(DOCS_MCP_CLAUDE_CODE_COMMAND);
  });

  it("guide path points at an existing heading", () => {
    expect(DOCS_MCP_GUIDE_PATH).toBe("/guides/agent-skills/#use-the-docs-mcp-server");
    expect(read("src/content/docs/guides/agent-skills.mdx")).toContain("## Use the docs MCP server");
  });
});

describe("CopyPage docs MCP menu", () => {
  const src = read("src/components/CopyPage.astro");

  it.each([
    ["agent_prompt", "data-ra-copy-text={agentPrompt}"],
    ["mcp_claude_code", "data-ra-copy-text={DOCS_MCP_CLAUDE_CODE_COMMAND}"],
    ["mcp_cursor", "href={DOCS_MCP_CURSOR_URL}"],
    ["mcp_vscode", "href={DOCS_MCP_VSCODE_URL}"],
    ["mcp_config", "data-ra-copy-text={DOCS_MCP_CONFIG_JSON}"],
    ["mcp_guide", "href={DOCS_MCP_GUIDE_PATH}"],
  ])("menu item %s is a menuitem wired to its payload", (action, payload) => {
    const tag = src.match(new RegExp(`<(?:a|button)\\b[^>]*data-ra-action="${action}"[^>]*>`))?.[0] ?? "";
    expect(tag).toContain('role="menuitem"');
    expect(tag).toContain('tabindex="-1"');
    expect(tag).toContain(payload);
  });

  it("every action fires copy_page and copy-text items copy their own text", () => {
    expect(src).toContain('fn?.("copy_page", { action, path: location.pathname });');
    expect(src).toContain("navigator.clipboard.writeText(copyText)");
  });

  it("home page and quickstart point to the canonical install section", () => {
    for (const page of ["src/content/docs/index.mdx", "src/content/docs/guides/quickstart.mdx"]) {
      const body = read(page);
      expect(body).toContain("Build with your coding agent");
      expect(body).toContain("(/guides/agent-skills/#use-the-docs-mcp-server)");
    }
  });
});
