/**
 * @reactive-agents/docs-mcp: an MCP server that answers from the Reactive Agents docs, consumer
 * skills and examples bundled at build time, pinned to this package's version. Offline.
 *
 * Most users run the `reactive-agents-docs-mcp` bin from their coding agent. The exports below
 * embed the same server in another process or test it in memory.
 *
 * @unstable New package; tool names and outputs may change between minors.
 */
export {
  BUNDLED_CONTENT_URLS,
  DOC_TYPES,
  isDocType,
  loadBundledContent,
  loadContentFile,
  parseContentBundle,
  type ContentBundle,
  type ContentError,
  type ContentResult,
  type DocPage,
  type DocType,
  type ExampleEntry,
  type Heading,
  type SkillEntry,
} from "./content.js";
export {
  asksForReleaseNotes,
  buildSearchIndex,
  intentOf,
  search,
  tokenize,
  type ContentKind,
  type QueryIntent,
  type SearchHit,
  type SearchIndex,
  type SearchOptions,
} from "./search.js";
export {
  attributedUrl,
  createDocsServer,
  DOC_TYPE_FILTERS,
  DOCS_ATTRIBUTION,
  normalizeDocPath,
  normalizeExamplePath,
  RESOURCE_SCHEME,
  SERVER_NAME,
  TOOL_NAMES,
  TOOLS,
} from "./server.js";
