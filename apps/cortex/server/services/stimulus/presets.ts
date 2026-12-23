/**
 * Thin declarative trigger presets ONLY.
 *
 * ZERO connector-specific networking code: every preset resolves purely to one
 * of the 4 generic transport configs (`delta_poll`, `webhook`, `socket`, `local_watch`)
 * so any future connector or custom user API works automatically.
 */
import type {
  DeltaPollConfig,
  LocalWatchConfig,
  SocketIngressConfig,
  WebhookIngressConfig,
} from "./types.js";
import type { TriggerFlowControl, TriggerMatcherGroup } from "../triggers-eval.js";

export type TriggerPresetId =
  | "notion-delta-poll"
  | "notion-webhook"
  | "github-etag-poll"
  | "github-pr-poll"
  | "github-ci-failure"
  | "linear-delta-poll"
  | "rss-changelog-poll"
  | "slack-socket"
  | "local-fs-watch";

export type PresetTransportKind = "delta_poll" | "webhook" | "socket" | "local_watch";

export interface TriggerPresetDefinition {
  readonly id: TriggerPresetId;
  readonly label: string;
  readonly transportLabel: string;
  readonly kind: PresetTransportKind;
  readonly description: string;
  readonly defaultName: string;
  readonly defaultPromptTemplate: string;
  readonly defaultMatchers?: TriggerMatcherGroup;
  readonly defaultFlowControl?: TriggerFlowControl;
  readonly config: {
    readonly presetId: TriggerPresetId;
    readonly deltaPoll?: DeltaPollConfig;
    readonly webhook?: WebhookIngressConfig;
    readonly socket?: SocketIngressConfig;
    readonly localWatch?: LocalWatchConfig;
  };
}

/** Declarative catalog of zero-friction presets over the 4 generic transport engines. */
export const TRIGGER_PRESETS: readonly TriggerPresetDefinition[] = [
  {
    id: "notion-delta-poll",
    label: "Notion Database Delta",
    transportLabel: "Delta Poll",
    kind: "delta_poll",
    description: "Zero-token REST delta poller tracking last_edited_time with persisted cursor.",
    defaultName: "Notion Database Updates",
    defaultPromptTemplate: "Review updated Notion page {{event.payload.id}} (edited {{event.payload.last_edited_time}}).",
    config: {
      presetId: "notion-delta-poll",
      deltaPoll: {
        url: "https://api.notion.com/v1/databases/{{databaseId}}/query",
        method: "POST",
        headers: { "Notion-Version": "2022-06-28", "Content-Type": "application/json" },
        authSecretRef: "NOTION_TOKEN",
        bodyJson: '{"sorts":[{"timestamp":"last_edited_time","direction":"descending"}],"page_size":20}',
        itemsPath: "results",
        itemIdPath: "id",
        updatedAtPath: "last_edited_time",
        cursorPath: "last_edited_time",
        intervalSec: 60,
        eventName: "notion.page.updated",
      },
    },
  },
  {
    id: "notion-webhook",
    label: "Notion Signed Webhook",
    transportLabel: "Webhook",
    kind: "webhook",
    description: "Signed HTTP webhook with automatic verification_token handshake.",
    defaultName: "Notion Webhook",
    defaultPromptTemplate: "Handle Notion event {{event.name}} for entity {{event.payload.entity.id}}.",
    config: {
      presetId: "notion-webhook",
      webhook: {
        signatureHeader: "x-notion-signature",
        hmacAlgorithm: "sha256",
        secretRef: "NOTION_WEBHOOK_SECRET",
        challengeField: "verification_token",
        eventTypePath: "type",
        eventName: "notion.webhook",
      },
    },
  },
  {
    id: "github-etag-poll",
    label: "GitHub ETag 304 Poll",
    transportLabel: "Delta Poll",
    kind: "delta_poll",
    description: "Conditional ETag (If-None-Match / 304 Not Modified) REST poller with 0-token idle checks.",
    defaultName: "GitHub Repo Issues",
    defaultPromptTemplate: "Triage GitHub issue #{{event.payload.number}}: {{event.payload.title}}",
    config: {
      presetId: "github-etag-poll",
      deltaPoll: {
        url: "https://api.github.com/repos/owner/repo/issues?state=open&sort=updated",
        method: "GET",
        headers: { Accept: "application/vnd.github+json" },
        authSecretRef: "GITHUB_TOKEN",
        etagHeader: "If-None-Match",
        itemsPath: "",
        itemIdPath: "id",
        updatedAtPath: "updated_at",
        cursorPath: "updated_at",
        intervalSec: 60,
        eventName: "github.issue.updated",
      },
    },
  },
  {
    id: "github-pr-poll",
    label: "GitHub Pull Requests",
    transportLabel: "Delta Poll",
    kind: "delta_poll",
    description: "Zero-token ETag poller for ready-for-review pull requests with draft filter.",
    defaultName: "GitHub Ready PRs",
    defaultPromptTemplate: "Review GitHub PR #{{event.payload.number}}: {{event.payload.title}}",
    defaultMatchers: {
      logic: "all",
      conditions: [{ field: "draft", op: "eq", value: false }],
    },
    defaultFlowControl: {
      dedupeKeyTemplate: "pr-{{event.payload.id}}-{{event.payload.updated_at}}",
    },
    config: {
      presetId: "github-pr-poll",
      deltaPoll: {
        url: "https://api.github.com/repos/owner/repo/pulls?state=open&sort=updated&direction=desc",
        method: "GET",
        headers: { Accept: "application/vnd.github+json" },
        authSecretRef: "GITHUB_TOKEN",
        etagHeader: "If-None-Match",
        itemsPath: "",
        itemIdPath: "id",
        updatedAtPath: "updated_at",
        cursorPath: "updated_at",
        intervalSec: 60,
        eventName: "github.pr.updated",
      },
    },
  },
  {
    id: "github-ci-failure",
    label: "GitHub CI Failures",
    transportLabel: "Delta Poll",
    kind: "delta_poll",
    description: "Zero-token poller for failed GitHub Actions workflow runs.",
    defaultName: "GitHub CI Failure Watch",
    defaultPromptTemplate: "Diagnose failed workflow {{event.payload.name}} on branch {{event.payload.head_branch}} (run {{event.payload.id}}).",
    defaultMatchers: {
      logic: "all",
      conditions: [{ field: "conclusion", op: "eq", value: "failure" }],
    },
    defaultFlowControl: {
      dedupeKeyTemplate: "ci-{{event.payload.id}}",
    },
    config: {
      presetId: "github-ci-failure",
      deltaPoll: {
        url: "https://api.github.com/repos/owner/repo/actions/runs?per_page=10",
        method: "GET",
        headers: { Accept: "application/vnd.github+json" },
        authSecretRef: "GITHUB_TOKEN",
        etagHeader: "If-None-Match",
        itemsPath: "workflow_runs",
        itemIdPath: "id",
        updatedAtPath: "updated_at",
        cursorPath: "updated_at",
        intervalSec: 60,
        eventName: "github.ci.failed",
      },
    },
  },
  {
    id: "rss-changelog-poll",
    label: "RSS / Changelog Feed",
    transportLabel: "Delta Poll",
    kind: "delta_poll",
    description: "Zero-token conditional ETag poller for JSON/changelog/release feeds.",
    defaultName: "Changelog Feed Watch",
    defaultPromptTemplate: "Summarize new release/entry: {{event.payload.title}} ({{event.payload.url}}).",
    config: {
      presetId: "rss-changelog-poll",
      deltaPoll: {
        url: "https://example.com/feed.json",
        method: "GET",
        etagHeader: "If-None-Match",
        itemsPath: "items",
        itemIdPath: "id",
        updatedAtPath: "date_published",
        cursorPath: "date_published",
        intervalSec: 300,
        eventName: "feed.item.published",
      },
    },
  },
  {
    id: "linear-delta-poll",
    label: "Linear GraphQL Delta",
    transportLabel: "Delta Poll",
    kind: "delta_poll",
    description: "Zero-token GraphQL delta poller tracking updatedAt cursor.",
    defaultName: "Linear Issue Updates",
    defaultPromptTemplate: "Triage Linear issue {{event.payload.identifier}}: {{event.payload.title}}",
    config: {
      presetId: "linear-delta-poll",
      deltaPoll: {
        url: "https://api.linear.app/graphql",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        authSecretRef: "LINEAR_API_KEY",
        authScheme: "",
        bodyJson: '{"query":"{ issues(first: 20, orderBy: updatedAt) { nodes { id identifier title updatedAt } } }"}',
        itemsPath: "data.issues.nodes",
        itemIdPath: "id",
        updatedAtPath: "updatedAt",
        cursorPath: "updatedAt",
        intervalSec: 60,
        eventName: "linear.issue.updated",
      },
    },
  },
  {
    id: "slack-socket",
    label: "Slack Socket Mode",
    transportLabel: "Socket",
    kind: "socket",
    description: "Outbound WSS listener via apps.connections.open handshake with automatic envelope_id ack.",
    defaultName: "Slack Socket Events",
    defaultPromptTemplate: "Respond to Slack {{event.name}}: {{event.payload.text}}",
    config: {
      presetId: "slack-socket",
      socket: {
        mode: "ws",
        handshakeUrl: "https://slack.com/api/apps.connections.open",
        handshakeMethod: "POST",
        handshakeUrlPath: "url",
        authSecretRef: "SLACK_APP_TOKEN",
        ackTemplate: '{"envelope_id":"{{envelope_id}}"}',
        eventPath: "payload.event",
        eventTypePath: "payload.event.type",
        reconnectBaseMs: 1000,
        reconnectMaxMs: 30000,
        eventName: "slack.event",
      },
    },
  },
  {
    id: "local-fs-watch",
    label: "Local Workspace Watch",
    transportLabel: "Local Watch",
    kind: "local_watch",
    description: "Debounced local filesystem watcher emitting unified Stimuli on matching file edits.",
    defaultName: "Workspace File Watch",
    defaultPromptTemplate: "Inspect local file change {{event.payload.filename}} ({{event.payload.eventType}}).",
    config: {
      presetId: "local-fs-watch",
      localWatch: {
        paths: ["."],
        glob: "**/*.md",
        debounceMs: 500,
        eventName: "local.file.changed",
      },
    },
  },
];

export const TRIGGER_PRESET_IDS: readonly TriggerPresetId[] = TRIGGER_PRESETS.map((p) => p.id);

/** Alias exposing thin data-driven Recipes over generic Source + Filter + Gate primitives. */
export const REFLEX_RECIPES: readonly TriggerPresetDefinition[] = TRIGGER_PRESETS;

/** Find a data-driven recipe by ID, returning `undefined` when unknown. */
export function findReflexRecipe(recipeId: string): TriggerPresetDefinition | undefined {
  const normalized = recipeId.trim();
  return TRIGGER_PRESETS.find((p) => p.id === normalized);
}

/**
 * Expand a thin data-driven recipe ID into editable generic trigger fields
 * (`kind`, `name`, `config`, `matchers`, `flowControl`, `promptTemplate`)
 * with optional caller overrides.
 */
export function expandReflexRecipe(
  recipeId: string,
  overrides?: {
    readonly name?: string;
    readonly url?: string;
    readonly authSecretRef?: string;
    readonly secretRef?: string;
    readonly intervalSec?: number;
    readonly paths?: readonly string[];
    readonly glob?: string;
    readonly promptTemplate?: string;
  },
): {
  readonly kind: PresetTransportKind;
  readonly name: string;
  readonly config: TriggerPresetDefinition["config"];
  readonly matchers?: TriggerMatcherGroup;
  readonly flowControl?: TriggerFlowControl;
  readonly promptTemplate: string;
} | null {
  const found = findReflexRecipe(recipeId);
  if (!found) return null;
  const resolved = resolveTriggerPreset(found.id, overrides);
  return {
    kind: resolved.kind,
    name: overrides?.name?.trim() || resolved.defaultName,
    config: resolved.config,
    ...(resolved.defaultMatchers ? { matchers: resolved.defaultMatchers } : {}),
    ...(resolved.defaultFlowControl ? { flowControl: resolved.defaultFlowControl } : {}),
    promptTemplate: overrides?.promptTemplate ?? resolved.defaultPromptTemplate,
  };
}

/** Resolve a declarative preset id into its pure generic transport configuration. */
export function resolveTriggerPreset(
  presetId: TriggerPresetId,
  overrides?: {
    readonly url?: string;
    readonly authSecretRef?: string;
    readonly secretRef?: string;
    readonly intervalSec?: number;
    readonly paths?: readonly string[];
    readonly glob?: string;
  },
): TriggerPresetDefinition {
  const base = TRIGGER_PRESETS.find((p) => p.id === presetId) ?? TRIGGER_PRESETS[0]!;
  if (!overrides) return base;

  if (base.kind === "delta_poll" && base.config.deltaPoll) {
    return {
      ...base,
      config: {
        ...base.config,
        deltaPoll: {
          ...base.config.deltaPoll,
          ...(overrides.url ? { url: overrides.url } : {}),
          ...(overrides.authSecretRef ? { authSecretRef: overrides.authSecretRef } : {}),
          ...(overrides.intervalSec !== undefined ? { intervalSec: overrides.intervalSec } : {}),
        },
      },
    };
  }
  if (base.kind === "webhook" && base.config.webhook) {
    return {
      ...base,
      config: {
        ...base.config,
        webhook: {
          ...base.config.webhook,
          ...(overrides.secretRef ? { secretRef: overrides.secretRef } : {}),
        },
      },
    };
  }
  if (base.kind === "socket" && base.config.socket) {
    return {
      ...base,
      config: {
        ...base.config,
        socket: {
          ...base.config.socket,
          ...(overrides.url ? { connectUrl: overrides.url } : {}),
          ...(overrides.authSecretRef ? { authSecretRef: overrides.authSecretRef } : {}),
        },
      },
    };
  }
  if (base.kind === "local_watch" && base.config.localWatch) {
    return {
      ...base,
      config: {
        ...base.config,
        localWatch: {
          ...base.config.localWatch,
          ...(overrides.paths && overrides.paths.length > 0 ? { paths: [...overrides.paths] } : {}),
          ...(overrides.glob ? { glob: overrides.glob } : {}),
        },
      },
    };
  }
  return base;
}
