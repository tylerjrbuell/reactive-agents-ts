#!/usr/bin/env node
/**
 * `reactive-agents-docs-mcp`: stdio MCP server with the Reactive Agents docs, skills and examples
 * bundled for this package version. stdout carries the MCP protocol, so diagnostics go to stderr.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadBundledContent } from "./content.js";
import { createDocsServer } from "./server.js";

const HELP = `reactive-agents-docs-mcp: Reactive Agents docs for coding agents, over MCP (stdio).

Usage:
  reactive-agents-docs-mcp            start the server on stdin/stdout
  reactive-agents-docs-mcp --version  print the bundled docs version
  reactive-agents-docs-mcp --help     print this help

Example (Claude Code):
  claude mcp add reactive-agents-docs -- npx -y @reactive-agents/docs-mcp
`;

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(HELP);
  process.exit(0);
}

const loaded = await loadBundledContent();
if (loaded._tag !== "Ok") {
  process.stderr.write(`reactive-agents-docs-mcp: ${loaded.message}\n`);
  process.exit(1);
}

if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write(`${loaded.bundle.version}\n`);
  process.exit(0);
}

createDocsServer(loaded.bundle)
  .connect(new StdioServerTransport())
  .catch((cause: unknown) => {
    process.stderr.write(`reactive-agents-docs-mcp: failed to start: ${String(cause)}\n`);
    process.exit(1);
  });
