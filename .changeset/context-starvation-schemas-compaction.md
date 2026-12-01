---
"@reactive-agents/reasoning": minor
---

Runs with many tools on a small context window no longer starve the conversation.

- **Compaction keeps a digest of every dropped tool result.** When history is compacted, the stub now carries one line per dropped result, oldest first: a small result (up to 400 chars) whole, a larger one as a one-line head plus its recall key. Before, a dropped result with no recall key (a short price lookup, for example) vanished, and models re-ran the tool.
- **Tool schemas get a bounded share of the input budget in index mode.** With the tool index on (the `local` and `mid` tier defaults), visible tool schemas fit 25% of the input budget. When the configured surface does not fit, the allowlist bounds permission, not visibility: required, relevant, used and discovered tools keep full schemas, keyword-relevant tools join while they fit, the index promotes compact schemas with the rest of the budget, and every remaining tool is listed by name and one line. A call to a listed tool by name still resolves, and its full schema is sent once used. Surfaces that fit are unchanged.
- **Compact profiles strip nested descriptions from MCP tool schemas.** On compact profiles (`toolSchemaDetail: "names-and-types"`), `description` is removed at every depth of a verbatim MCP parameter schema; the shape (type, properties, required, items, enum, anyOf/oneOf, validation keywords) is kept. Full-detail profiles are unchanged.
