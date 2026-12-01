/**
 * inputSchema shaped like Notion's `notion-update-data-source` MCP tool: the
 * `page_layout` parameter reaches its module shapes only through
 * `$ref: "#/$defs/..."` into the schema's ROOT `$defs`, and one definition
 * references another (`pageLayoutPropertiesModule` -> `pageLayoutPropertyEntry`).
 * Trimmed from the live schema cached by Cortex on 2026-12-01 (descriptions
 * shortened, main/tab areas dropped); the `$ref` graph is unchanged.
 * Same shape in notion-query-data-sources, notion-query-meeting-notes and
 * notion-query-sessions.
 */
export const NOTION_UPDATE_DATA_SOURCE_INPUT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    data_source_id: { type: "string", description: "The data source to update." },
    page_layout: {
      type: "object",
      description: "The page layout for pages in this data source.",
      properties: {
        sidebar: {
          description: "Sidebar modules in order.",
          type: "array",
          items: {
            anyOf: [
              { $ref: "#/$defs/pageLayoutPropertiesModule" },
              { $ref: "#/$defs/pageLayoutPropertyModule" },
            ],
          },
        },
      },
      additionalProperties: false,
    },
  },
  required: ["data_source_id"],
  additionalProperties: false,
  $defs: {
    pageLayoutPropertiesModule: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["properties"] },
        properties: { type: "array", items: { $ref: "#/$defs/pageLayoutPropertyEntry" } },
      },
      required: ["type"],
      additionalProperties: false,
    },
    pageLayoutPropertyEntry: {
      type: "object",
      properties: {
        property: { type: "string", description: "The property name." },
        visibility: { type: "string", enum: ["show", "hide_if_empty", "hide"] },
      },
      required: ["property"],
      additionalProperties: false,
    },
    pageLayoutPropertyModule: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["property"] },
        property: { type: "string" },
      },
      required: ["type", "property"],
      additionalProperties: false,
    },
    unused: { type: "string", description: "Referenced by no parameter; must not ship." },
  },
} as const;
