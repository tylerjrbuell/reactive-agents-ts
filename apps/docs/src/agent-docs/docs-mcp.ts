/**
 * One-click install payloads for the docs MCP server (`@reactive-agents/docs-mcp`),
 * used by the "Copy page" menu (`CopyPage.astro`).
 *
 * Everything here is computed at build time from one server config, so the
 * Claude Code command, the Cursor and VS Code install links and the JSON
 * snippet cannot drift apart. The canonical install text for people lives in
 * `guides/agent-skills.mdx#use-the-docs-mcp-server`; these values must match it
 * (pinned by `tests/docs-mcp-actions.test.ts`, together with the package name
 * and tool names in `packages/docs-mcp`).
 */
import { DOCS_ORIGIN } from "./page-markdown";

/** Server name the agent sees; matches the scaffolded `.mcp.json` and the guide. */
export const DOCS_MCP_SERVER_NAME = "reactive-agents-docs";

/** npm package that serves the docs, skills and examples as MCP tools. */
export const DOCS_MCP_PACKAGE = "@reactive-agents/docs-mcp";

/** Canonical docs section with the install steps for every client. */
export const DOCS_MCP_GUIDE_PATH = "/guides/agent-skills/#use-the-docs-mcp-server";

/** stdio launch config shared by every client. */
export const DOCS_MCP_SERVER_CONFIG = {
  command: "npx",
  args: ["-y", DOCS_MCP_PACKAGE],
} as const;

/** Claude Code: register the server from a terminal. */
export const DOCS_MCP_CLAUDE_CODE_COMMAND = `claude mcp add ${DOCS_MCP_SERVER_NAME} -- npx -y ${DOCS_MCP_PACKAGE}`;

/**
 * Cursor install deeplink. Cursor's documented format: `config` is the base64
 * of the raw server-config JSON (not URL-encoded JSON).
 */
export const DOCS_MCP_CURSOR_URL =
  `cursor://anysphere.cursor-deeplink/mcp/install?name=${DOCS_MCP_SERVER_NAME}` +
  `&config=${btoa(JSON.stringify(DOCS_MCP_SERVER_CONFIG))}`;

/**
 * VS Code install link. NOTE: this `vscode:mcp/install?<url-encoded JSON>`
 * format comes from community sources, not official VS Code documentation;
 * recheck it if VS Code changes its MCP install handler.
 */
export const DOCS_MCP_VSCODE_URL = `vscode:mcp/install?${encodeURIComponent(
  JSON.stringify({ name: DOCS_MCP_SERVER_NAME, ...DOCS_MCP_SERVER_CONFIG }),
)}`;

/** `mcpServers` snippet for `.cursor/mcp.json` and other JSON-configured clients. */
export const DOCS_MCP_CONFIG_JSON = JSON.stringify(
  { mcpServers: { [DOCS_MCP_SERVER_NAME]: DOCS_MCP_SERVER_CONFIG } },
  null,
  2,
);

/** Docs MCP tools the prompt tells the agent to use (all exist in `packages/docs-mcp/src/server.ts`). */
export const DOCS_MCP_PROMPT_TOOLS = ["search_docs", "get_doc", "get_skill", "get_example"] as const;

/** Label on the prompt's page link, so a visit it causes is counted as coming from the Copy page menu. */
export const DOCS_COPY_PAGE_ATTRIBUTION = "utm_source=docs-copy-page";

/**
 * Short prompt for a coding agent: build from this page using the docs MCP
 * tools, falling back to the page's markdown twin when the server is absent.
 *
 * Only the page link carries {@link DOCS_COPY_PAGE_ATTRIBUTION}. The markdown
 * twin and `llms.txt` links stay bare: agents fetch those per link, and a
 * parameter there costs tokens and adds noise to the URLs they cite.
 */
export function docsMcpAgentPrompt(pageUrl: string, markdownUrl: string): string {
  const attributedPageUrl = `${pageUrl}${pageUrl.includes("?") ? "&" : "?"}${DOCS_COPY_PAGE_ATTRIBUTION}`;
  return [
    `Help me build with Reactive Agents (TypeScript, npm package "reactive-agents").`,
    `Use the ${DOCS_MCP_SERVER_NAME} MCP tools (${DOCS_MCP_PROMPT_TOOLS.join(", ")}) to look up the current API before you write code, and trust them over your training data. Start from this page: ${attributedPageUrl}`,
    `If those MCP tools are not available, read ${markdownUrl} (page index: ${DOCS_ORIGIN}/llms.txt) and tell me I can add the server with: ${DOCS_MCP_CLAUDE_CODE_COMMAND}`,
  ].join("\n\n");
}
