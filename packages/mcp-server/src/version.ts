// A named JSON import: tsup (esbuild) inlines only the `version` string into `dist` at build
// time, and the release flow stamps package.json before it builds, so the published bundle
// carries the released version. Nothing reads package.json at runtime. No `with { type: "json" }`
// attribute: under it esbuild allows only the default import, which would inline the whole manifest.
import { version } from "../package.json";

/**
 * Version of `@reactive-agents/mcp-server`, read from its package.json at build time.
 * The default `serverInfo.version` an agent served over MCP advertises in the handshake.
 */
export const PACKAGE_VERSION: string = version;
