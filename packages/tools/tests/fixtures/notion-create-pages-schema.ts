/**
 * inputSchema shaped like Notion's `notion-create-pages` MCP tool: an array of
 * page objects, a parent given as one of several object shapes (`anyOf`), an
 * enum, a type array, and an integer. Approximated from the public tool; the
 * live schema was not recorded in the 2026-12-01 trace.
 */
export const NOTION_CREATE_PAGES_INPUT_SCHEMA = {
  type: "object",
  properties: {
    pages: {
      type: "array",
      description: "The pages to create.",
      maxItems: 100,
      items: {
        type: "object",
        properties: {
          properties: {
            type: "object",
            description: "Page properties; `title` holds the page title.",
            additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }] },
          },
          content: { type: "string", description: "Page body in Notion-flavored Markdown." },
          template_id: { type: "string" },
        },
        required: ["properties"],
        additionalProperties: false,
      },
    },
    parent: {
      description: "Where to create the pages.",
      anyOf: [
        { type: "object", properties: { page_id: { type: "string" } }, required: ["page_id"] },
        { type: "object", properties: { database_id: { type: "string" } }, required: ["database_id"] },
      ],
    },
    icon_mode: { type: "string", enum: ["emoji", "none"], default: "none", description: "Page icon." },
    note: { type: ["string", "null"], description: "Optional note." },
    position: { type: "integer", description: "Insert position." },
    value: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
  },
  required: ["pages"],
} as const;
