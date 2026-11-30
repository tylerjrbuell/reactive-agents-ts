---
title: Portable Agent File (Open Agent Spec)
description: >-
  Save an agent as one Open Agent Spec JSON file and load it back: the field
  mapping, secrets, code tools, import results, errors and limits.
topic: config-reference
related:
  - reference/configuration
  - reference/builder-api
---

An agent file is one JSON document that describes an agent. You write it from an `AgentConfig` and load it back into the same `AgentConfig`, so the agent you build in code can be saved, checked into a repository and loaded somewhere else. The `rax` CLI runs and serves the same file (see [Run a file from the CLI](#run-a-file-from-the-cli)), and the Cortex Lab exports and imports it (see [Export and import in Cortex](#export-and-import-in-cortex)).

The file is an [Open Agent Spec](https://github.com/oracle/agent-spec) `Agent` document. Open Agent Spec is an open, declarative and framework-neutral agent format with a versioned language spec. Its files carry no executable code and no inline secrets, which matches how Reactive Agents treats configuration. Portable fields sit in their standard Agent Spec places, so another Agent Spec runtime can read the core agent. Settings only Reactive Agents understands sit under `metadata["reactive-agents"]`, which the spec allows.

Three functions do the work. They are exported from `reactive-agents` and `@reactive-agents/runtime`:

| Function | Does |
|---|---|
| `agentConfigToAgentSpec(config, options?)` | `AgentConfig` to an Agent Spec `Agent` document (a plain object). |
| `agentConfigFromAgentSpec(doc, options?)` | Agent Spec document to `AgentConfig`. Returns an `Effect` that fails with `AgentSpecError`. |
| `loadAgentFile(path, options?)` | Reads a JSON file: an Agent Spec document or a plain `AgentConfig` JSON. Fails with `AgentSpecError` or `AgentFileReadError`. |

This API is new and [unstable](/reference/stability/#whats-unstable-as-of-v019): the mapping may still change between minor versions. The file format itself is versioned (see [Versions](#versions)).

## Write a file

```typescript
import { writeFile } from "node:fs/promises";
import { agentConfigToAgentSpec } from "reactive-agents";

const doc = agentConfigToAgentSpec(
  {
    name: "Release Assistant",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    systemPrompt: "You prepare release notes.",
    persona: { role: "release engineer", tone: "concise" },
    mcpServers: [
      {
        name: "github",
        transport: "streamable-http",
        endpoint: "https://api.example.com/mcp",
        headers: { Authorization: "Bearer <token>" },
      },
    ],
    approvalPolicy: { mode: "block", tools: ["publish_release"] },
    gateway: { webhooks: [{ path: "/hook", adapter: "github", secret: "<webhook secret>" }] },
    userInteraction: { timeoutMs: 60000 },
  },
  {
    // Tools defined in code are declared by name and inputs only.
    tools: [{ name: "publish_release", description: "Publish a GitHub release", inputs: [{ title: "tag", type: "string" }] }],
  },
);

await writeFile("release-assistant.agent.json", JSON.stringify(doc, null, 2));
```

`agentConfigToAgentSpec` is a pure function. Its options:

| Option | Effect |
|---|---|
| `tools` | Code tools (`defineTool`, host tools) to declare as `ServerTool` entries: `{ name, description?, inputs? }`. `inputs` are Agent Spec input properties: JSON Schema objects with a `title` (the argument name). |
| `llmUrl` | Written to `llm_config.url`. `AgentConfig` has no endpoint field, so pass the model endpoint here. For Ollama it defaults to `http://localhost:11434`, because `OllamaConfig` requires a `url`. |

## The file

The example above writes this document. It is the `anthropic-http-tool.agent.json` fixture in the runtime tests, which pin the exact output:

```json
{
  "component_type": "Agent",
  "id": "release-assistant",
  "name": "Release Assistant",
  "description": null,
  "metadata": {
    "reactive-agents": {
      "schemaVersion": 1,
      "config": {
        "persona": { "role": "release engineer", "tone": "concise" },
        "approvalPolicy": { "mode": "block", "tools": ["publish_release"] },
        "gateway": {
          "webhooks": [{ "path": "/hook", "adapter": "github", "secret": { "$env": "GATEWAY_HOOK_SECRET" } }]
        },
        "userInteraction": { "timeoutMs": 60000 }
      },
      "generatedId": true
    }
  },
  "inputs": [],
  "outputs": [],
  "system_prompt": "You prepare release notes.\n\nRole: release engineer\nTone: concise",
  "llm_config": {
    "component_type": "LlmConfig",
    "id": "release-assistant-llm",
    "name": "claude-sonnet-4-5",
    "description": null,
    "metadata": {},
    "model_id": "claude-sonnet-4-5",
    "default_generation_parameters": null,
    "provider": "anthropic",
    "api_key": { "$component_ref": "release-assistant-llm.api_key" }
  },
  "tools": [
    {
      "component_type": "ServerTool",
      "id": "tool-publish-release",
      "name": "publish_release",
      "description": "Publish a GitHub release",
      "metadata": {},
      "inputs": [{ "title": "tag", "type": "string" }],
      "outputs": [],
      "requires_confirmation": true
    }
  ],
  "toolboxes": [
    {
      "component_type": "MCPToolBox",
      "id": "mcp-github",
      "name": "github",
      "description": null,
      "metadata": {
        "reactive-agents": {
          "schemaVersion": 1,
          "server": { "headers": { "Authorization": { "$env": "MCP_GITHUB_AUTHORIZATION" } } }
        }
      },
      "client_transport": {
        "component_type": "StreamableHTTPTransport",
        "id": "mcp-github-transport",
        "name": "mcp-github-transport",
        "description": null,
        "metadata": {},
        "url": "https://api.example.com/mcp",
        "headers": null,
        "sensitive_headers": { "$component_ref": "mcp-github-transport.sensitive_headers" }
      },
      "tool_filter": null,
      "requires_confirmation": false
    }
  ],
  "human_in_the_loop": true,
  "agentspec_version": "26.1.2"
}
```

Field names follow the Agent Spec reference implementation (pyagentspec): the type is `component_type`, the model block is `llm_config`, and a reference is `{ "$component_ref": "<id>" }`.

## Field mapping

| `AgentConfig` | Agent Spec | Notes |
|---|---|---|
| `name` | `name` | |
| `agentId` | `id` | With no `agentId`, the `id` is made from the name (`Release Assistant` becomes `release-assistant`) and the metadata records `generatedId: true`, so import does not invent an `agentId`. |
| `systemPrompt` and `persona` | `system_prompt` | The persona's `name`, `role`, `background`, `instructions` and `tone` are appended as `Role: ...` lines, so other runtimes see them. The exact `persona` object also stays in the metadata, and import splits the prompt back. |
| `provider`, `model` | `llm_config` and its `model_id` | `ollama` writes `OllamaConfig` (with `url`), `openai` writes `OpenAiConfig`, `gemini` writes `GeminiConfig`, and every other provider writes a base `LlmConfig` with `provider` set. On import, a base `LlmConfig` with `provider: "google"` reads as `gemini`. |
| `temperature`, `maxTokens` | `llm_config.default_generation_parameters` (`temperature`, `max_tokens`) | |
| `mcpServers` with `stdio`, `sse` or `streamable-http` | `toolboxes`: one `MCPToolBox` per server with a `StdioTransport`, `SSETransport` or `StreamableHTTPTransport` | `command`, `args` and `cwd` (stdio) or the `endpoint` as `url` (HTTP) go to the transport. Other server fields (`env`, `headers`, `readOnly`, `trustAnnotations`, ...) go to the toolbox's own `metadata["reactive-agents"].server`. A stdio server whose `transport` was inferred from `command` keeps it unset on import. |
| `mcpServers` with `websocket`, or an endpoint with no `transport` | `metadata["reactive-agents"].config.mcpServers` | Agent Spec has no standard transport for them. |
| `userInteraction` | `human_in_the_loop` | `true` when `userInteraction` is set and not `false`. An options object (`{ timeoutMs }`) and an explicit `false` also stay in the metadata. |
| `approvalPolicy.tools` | `requires_confirmation` on each declared tool | The whole `approvalPolicy` also stays in the metadata. |
| Code tools (the `tools` export option) | `tools`: `ServerTool` entries | Name, description and inputs only, never code. |
| Everything else (reasoning, memory, guardrails, cost, execution, gateway, ...) | `metadata["reactive-agents"]` = `{ schemaVersion: 1, config }` | |

Import reverses each row. **Standard fields win:** if a person or another tool edits `system_prompt`, `llm_config.model_id` or `human_in_the_loop`, the edited value is used, and the metadata only fills fields that have no standard home.

`human_in_the_loop` defaults to `true` in the spec, so a document from another runtime that leaves it out imports with `userInteraction: true`. With `human_in_the_loop: false`, `userInteraction` is left unset unless the metadata says `false`. On import, every declared tool with `requires_confirmation: true` is added to `approvalPolicy.tools`.

## Secrets

Secrets are never written to the file.

- **Provider API keys** become a sensitive-field reference, for example `{ "$component_ref": "release-assistant-llm.api_key" }` (for Gemini it sits under `llm_config.auth`). Keyless providers (`ollama`, `test`, `litellm`) get no reference. Reactive Agents reads provider keys from its own environment variables, so import does not resolve these references, and a literal `api_key` in a foreign document is never copied (it is listed in `ignored`). `rax run --agent` and `rax serve --agent` also fall back to a key saved with [`rax keys set <provider>`](/reference/cli/keys/) when the environment variable is not set.
- **MCP header values** make the transport's `sensitive_headers` a reference, and the values sit in the toolbox metadata as environment references.
- **Other secret values** (MCP `env` values, and any `apiKey`, `secret` or `password` string) become `{ "$env": "NAME" }` markers.

Environment names follow the same rules as [`agentConfigToSource`](/reference/builder-api/#config-as-code-agentconfigtosource): an MCP `env` value keeps its key (`FS_TOKEN`), an MCP header becomes `MCP_<SERVER>_<HEADER>` (`MCP_GITHUB_AUTHORIZATION`), and other secrets get an upper-snake name from where they sit (a gateway webhook `secret` on `/hook` becomes `GATEWAY_HOOK_SECRET`).

On import, `{ "$env": "NAME" }` markers resolve from the `env` option. `agentConfigFromAgentSpec` defaults to an empty environment, so pass `{ env: process.env }` to use yours; `loadAgentFile` passes `process.env` by default. A secret that does not resolve is left out of the config, and its name is listed in `missingSecrets`. A `sensitive_headers` reference whose values are not in the metadata (a document from another runtime) is listed by its `$component_ref` id.

## Read a file

```typescript
import { Effect } from "effect";
import { agentConfigToBuilder, loadAgentFile } from "reactive-agents";

const loaded = await Effect.runPromise(loadAgentFile("./release-assistant.agent.json"));

// The file declares code tools by name; you supply each implementation.
const myTools = new Set(["publish_release"]);
const missingTools = loaded.requiredTools.filter((name) => !myTools.has(name));
if (missingTools.length > 0) throw new Error(`agent file needs tools: ${missingTools.join(", ")}`);
if (loaded.missingSecrets.length > 0) console.warn(`set these variables: ${loaded.missingSecrets.join(", ")}`);

const builder = await agentConfigToBuilder(loaded.config);
```

`loadAgentFile` reads a document with a `component_type` as Agent Spec, and anything else as a plain `AgentConfig` JSON (the output of `agentConfigToJSON`), so existing config files keep loading. To convert a document you already parsed, call `agentConfigFromAgentSpec`:

```typescript
import { readFile } from "node:fs/promises";
import { Effect } from "effect";
import { agentConfigFromAgentSpec, createAgent } from "reactive-agents";

const doc: unknown = JSON.parse(await readFile("./release-assistant.agent.json", "utf8"));
const { config, llmUrl } = await Effect.runPromise(agentConfigFromAgentSpec(doc, { env: process.env }));
if (llmUrl && config.provider === "ollama") process.env.OLLAMA_ENDPOINT = llmUrl;

const agent = await createAgent(config);
```

Both return an `AgentSpecImport`:

| Field | Meaning |
|---|---|
| `config` | The `AgentConfig`, ready for `agentConfigToBuilder` or `createAgent`. |
| `format` | `"agent-spec"` for an Agent Spec document, `"agent-config"` for plain `AgentConfig` JSON. |
| `requiredTools` | Names of the `ServerTool` and `ClientTool` entries. The file cannot carry their code: register an implementation for each name on the builder (see [Custom tools](/guides/tools/custom-tools/)), or fail naming the missing ones. |
| `missingSecrets` | Environment variable names (or `$component_ref` ids) of secrets that did not resolve. Their fields are left out. |
| `ignored` | Standard fields that were present but have no `AgentConfig` home, so they had no effect: a literal `llm_config.api_key`, `llm_config.retry_policy`, `llm_config.default_generation_parameters.top_p`, non-empty `inputs`, `outputs` or `transforms`, `description`, and a transport's `auth`. |
| `llmUrl` | `llm_config.url`, when set. `AgentConfig` has no endpoint field, so apply it yourself; for Ollama, set `OLLAMA_ENDPOINT`. |

References listed under `$referenced_components` anywhere in the document are inlined before the document is read.

## Errors

`agentConfigFromAgentSpec` and `loadAgentFile` fail with `AgentSpecError`. Its `reason`:

| `reason` | When |
|---|---|
| `unsupported-component` | The root is not an `Agent` (for example a `Flow`), or a tool, toolbox, transport or LLM config type has no mapping (for example a `RemoteTool` or a `VllmConfig`). A toolbox with a non-empty `tool_filter` also fails here. |
| `unsupported-version` | `agentspec_version` is newer than this reader, or `metadata["reactive-agents"].schemaVersion` is not `1`. |
| `unsupported-format` | `loadAgentFile` was given a `.yaml` or `.yml` path. |
| `invalid-document` | Malformed JSON, a document that does not match the Agent Spec schema, an `agentspec_version` that is not `YEAR.QUARTER.PATCH`, or a result that is not a valid `AgentConfig`. |

`loadAgentFile` fails with `AgentFileReadError` (with the `path`) when the file cannot be read.

## Versions

Two versions are in every file:

- `agentspec_version` versions the document. The writer writes `26.1.2` (`AGENT_SPEC_VERSION`). The reader accepts any version up to `26.4.0` (`AGENT_SPEC_MAX_READ_VERSION`, from `@reactive-agents/runtime`), and a document with no `agentspec_version`.
- `metadata["reactive-agents"].schemaVersion` versions the Reactive Agents block. It is `1`, and the reader refuses any other value.

## Limits

- **JSON only.** YAML agent files are not read yet.
- **`Agent` roots only.** A `Flow` (a multi-step workflow) or any other root fails with `unsupported-component`; it is never dropped silently.
- **No code.** Tools defined in code travel as declarations. The program that loads the file must provide their implementations.
- **The model endpoint is not part of `AgentConfig`.** It travels as `llm_config.url`: pass `llmUrl` on export and apply the returned `llmUrl` on import.
- **Lossy edges with other runtimes.** A document written by another Agent Spec runtime keeps only what maps: the fields listed in `ignored` have no effect, `tool_filter` is refused, provider keys come from your environment (or, under `rax`, the [key store](/reference/cli/keys/)), not the file, and an LLM config other than `OllamaConfig`, `OpenAiConfig`, `GeminiConfig` or a base `LlmConfig` with a Reactive Agents provider is refused. Another runtime reading a Reactive Agents file sees the standard fields and ignores the metadata block, so reasoning, memory, guardrails and the other metadata settings apply only in Reactive Agents.

## Run a file from the CLI

`rax run --agent` runs a file once and `rax serve --agent` serves it over A2A, or to MCP hosts with `--protocol mcp`:

```bash
rax run --agent release-assistant.agent.json "Draft the notes for v1.2"
rax run --agent release-assistant.agent.json "Draft the notes for v1.2" --provider ollama --model qwen3:8b
rax serve --agent release-assistant.agent.json --port 4000
rax serve --agent release-assistant.agent.json --protocol mcp --transport stdio
```

The last line is the command an MCP host (Claude Code, Cursor, Codex) starts to call the agent as a tool: [Serve an agent over MCP](/guides/serve-over-mcp/).

`--provider`, `--model` and `--name` override the file. A file with `requiredTools` is refused, because the CLI has no code tools to register. How the CLI applies `llm_config.url`, warnings and exit codes: [Run an agent file](/reference/cli/#run-an-agent-file).

## Export and import in Cortex

In the Cortex Lab, **Export > Agent file (JSON)** downloads the Builder's agent as `<name>.agent.json` and lists the Cortex-only settings the file leaves out. **Import** reads an Agent Spec document, a plain `AgentConfig` JSON or the Lab's older export, and lists what did not carry over: code tools, MCP servers Cortex has not saved, secret references (Cortex never reads secrets from a file), `ignored` fields and the model endpoint. A `Flow` root is refused. Details: [Lab builder](/features/cortex/lab-builder/).
