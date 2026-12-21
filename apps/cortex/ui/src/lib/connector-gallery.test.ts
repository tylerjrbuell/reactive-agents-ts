import { describe, expect, it } from "bun:test";
import {
  connectorStatusBadge,
  connectorTriggerHref,
  filterConnectors,
  presetToMcpDraft,
  summarizeGalleryCounts,
  transportBadgeLabel,
  type ConnectorGalleryItem,
} from "./connector-gallery.js";

const SAMPLE_ITEMS: readonly ConnectorGalleryItem[] = [
  {
    id: "github",
    name: "GitHub",
    tagline: "Repositories, pull requests, issues, and CI checks",
    description: "Official GitHub MCP server.",
    category: "engineering",
    transports: ["docker", "stdio", "streamable-http"],
    recommendedTransport: "docker",
    dockerImage: "ghcr.io/github/github-mcp-server",
    isDocker: true,
    activeTransport: "docker",
    status: "connected",
    configuredServerId: "srv-gh",
    configuredServerName: "github",
    enabled: true,
    cachedToolCount: 14,
    lastCheckedAt: 1700000000000,
    requiredEnv: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
    requiredHeaders: [],
    configuredEnvKeys: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
    configuredHeaderKeys: [],
    oauthSupported: false,
    defaultDraft: {
      name: "github",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "ghcr.io/github/github-mcp-server"],
      requiredEnv: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
      requiredHeaders: [],
      oauthSupported: false,
    },
    dockerDraft: {
      name: "github",
      transport: "stdio",
      command: "docker",
      args: ["run", "--rm", "-i", "ghcr.io/github/github-mcp-server"],
      requiredEnv: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
      requiredHeaders: [],
      oauthSupported: false,
    },
    webhookEvents: [
      {
        eventName: "github.pr.opened",
        label: "PR opened",
        description: "Pull request opened",
        defaultWebhookPath: "/webhooks/github",
      },
    ],
  },
  {
    id: "linear",
    name: "Linear",
    tagline: "Issues, cycles, project status, and triage workflows",
    description: "Linear MCP server.",
    category: "engineering",
    transports: ["streamable-http", "oauth"],
    recommendedTransport: "oauth",
    isDocker: false,
    activeTransport: null,
    status: "not-configured",
    configuredServerId: null,
    configuredServerName: null,
    enabled: false,
    cachedToolCount: 0,
    lastCheckedAt: null,
    requiredEnv: [],
    requiredHeaders: [],
    configuredEnvKeys: [],
    configuredHeaderKeys: [],
    oauthSupported: true,
    defaultDraft: {
      name: "linear",
      transport: "streamable-http",
      endpoint: "https://mcp.linear.app/mcp",
      requiredEnv: [],
      requiredHeaders: [],
      oauthSupported: true,
    },
    webhookEvents: [
      {
        eventName: "linear.issue.created",
        label: "Issue created",
        description: "Issue filed",
        defaultWebhookPath: "/webhooks/linear",
      },
    ],
  },
];

describe("connector-gallery UI helpers", () => {
  it("filters by search, category, and dockerOnly", () => {
    expect(filterConnectors(SAMPLE_ITEMS, { dockerOnly: true }).map((i) => i.id)).toEqual(["github"]);
    expect(filterConnectors(SAMPLE_ITEMS, { search: "linear.issue" }).map((i) => i.id)).toEqual(["linear"]);
    expect(filterConnectors(SAMPLE_ITEMS, { category: "analytics" })).toEqual([]);
  });

  it("maps statuses and transports cleanly", () => {
    expect(connectorStatusBadge("connected")).toEqual({ label: "Connected", tone: "ok" });
    expect(connectorStatusBadge("available-lazy")).toEqual({ label: "Available (lazy)", tone: "io" });
    expect(connectorStatusBadge("needs-sign-in")).toEqual({ label: "Needs sign-in", tone: "warn" });
    expect(transportBadgeLabel("docker")).toBe("Docker");
    expect(transportBadgeLabel("streamable-http")).toBe("HTTP");
  });

  it("converts presets into McpDraft with secret placeholders only (never raw values)", () => {
    const ghDraft = presetToMcpDraft(SAMPLE_ITEMS[0]!, { useDocker: true });
    expect(ghDraft.name).toBe("github");
    expect(ghDraft.command).toBe("docker");
    expect(ghDraft.args).toContain("ghcr.io/github/github-mcp-server");
    expect(ghDraft.env).toContain("{{secret.GITHUB_PERSONAL_ACCESS_TOKEN}}");

    const linearDraft = presetToMcpDraft(SAMPLE_ITEMS[1]!);
    expect(linearDraft.transport).toBe("streamable-http");
    expect(linearDraft.endpoint).toBe("https://mcp.linear.app/mcp");
  });

  it("builds trigger deep-links and summarizes counts", () => {
    const href = connectorTriggerHref("github.pr.opened", "/webhooks/github");
    expect(href).toBe("/autonomics?tab=triggers&newTriggerEvent=github.pr.opened&webhookPath=%2Fwebhooks%2Fgithub");

    const counts = summarizeGalleryCounts(SAMPLE_ITEMS);
    expect(counts.connected).toBe(1);
    expect(counts.dockerCount).toBe(1);
    expect(counts.label).toBe("1 connected");
  });
});
