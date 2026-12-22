/**
 * Groups and links of the "Browse the docs" map (`components/DocsMap.astro`),
 * shown on the home page and the 404 page. Both use the splash template, which
 * has no sidebar and no mobile menu, so this map is their way into the docs.
 *
 * Each group is one top-level sidebar group: same name, same order as the
 * `sidebar` array in `astro.config.mjs`. `tests/docs-map-sync.test.ts` fails
 * when the names or the order drift, when a link points at a page that does
 * not exist or is filed under another sidebar group, or when a group's
 * `overview` is not the first sidebar link of that group. Reference pages (rax
 * diagnose, the examples catalog) are filed under Reference, like in the
 * sidebar. Every href is a route
 * with a trailing slash (links in components are not covered by
 * starlight-links-validator).
 */
export interface DocsMapLink {
  /** Link text. */
  readonly text: string;
  /** Site-absolute route with a trailing slash. */
  readonly href: string;
}

export interface DocsMapGroup {
  /** Top-level sidebar group label, verbatim. */
  readonly name: string;
  /**
   * The group's overview page: the first sidebar link of the group. The map
   * heading links to it. Site-absolute route with a trailing slash.
   */
  readonly overview: string;
  /** Most-used pages of the group. */
  readonly links: readonly DocsMapLink[];
}

export const DOCS_MAP_GROUPS: readonly DocsMapGroup[] = [
  {
    name: "Get Started",
    overview: "/guides/introduction/",
    links: [
      { text: "Introduction", href: "/guides/introduction/" },
      { text: "Installation", href: "/guides/installation/" },
      { text: "Quickstart", href: "/guides/quickstart/" },
      { text: "Your First Agent", href: "/guides/your-first-agent/" },
      { text: "Compare with LangGraph", href: "/guides/reactive-agents-vs-langgraph/" },
    ],
  },
  {
    name: "Build",
    overview: "/guides/build/",
    links: [
      { text: "LLM Providers", href: "/features/llm-providers/" },
      { text: "Local Models", href: "/guides/local-models/" },
      { text: "Tools", href: "/guides/tools/" },
      { text: "Custom Tools", href: "/guides/tools/custom-tools/" },
      { text: "MCP Tools", href: "/guides/tools/mcp-tools/" },
      { text: "Memory", href: "/guides/memory/" },
      { text: "Structured Output", href: "/guides/structured-output/" },
      { text: "Streaming", href: "/features/streaming/" },
    ],
  },
  {
    name: "Frontend & UI",
    overview: "/features/frontend-and-ui/",
    links: [
      { text: "Overview", href: "/features/frontend-and-ui/" },
      { text: "React, Vue and Svelte", href: "/guides/web-integration/" },
      { text: "Drop-in UI Blocks", href: "/features/agentic-ui-blocks/" },
      { text: "Next.js Agent", href: "/cookbook/nextjs-ai-agent/" },
    ],
  },
  {
    name: "Reasoning & Harness",
    overview: "/guides/reasoning-and-harness/",
    links: [
      { text: "Reasoning Strategies", href: "/guides/reasoning/" },
      { text: "Choosing a Strategy", href: "/guides/choosing-strategies/" },
      { text: "Context Engineering", href: "/guides/context-engineering/" },
      { text: "Harness Controls", href: "/features/harness-control/" },
    ],
  },
  {
    name: "Observe & Verify",
    overview: "/guides/observe-and-verify/",
    links: [
      { text: "Observability", href: "/features/observability/" },
      { text: "OpenTelemetry Tracing", href: "/features/observe/" },
      { text: "Snapshot & Replay", href: "/features/snapshot-replay/" },
      { text: "Verification", href: "/features/verification/" },
      { text: "Evaluation", href: "/features/eval/" },
    ],
  },
  {
    name: "Cortex Studio",
    overview: "/features/cortex/",
    links: [
      { text: "Overview", href: "/features/cortex/" },
      { text: "Autonomics & Reflexes", href: "/features/cortex/autonomics-and-reflexes/" },
      { text: "Tour", href: "/features/cortex/tour/" },
      { text: "Chat and Composer", href: "/features/cortex/chat-and-composer/" },
      { text: "Run View and Traces", href: "/features/cortex/run-view-and-traces/" },
      { text: "Lab Builder", href: "/features/cortex/lab-builder/" },
    ],
  },
  {
    name: "Safety & Control",
    overview: "/guides/safety-and-control/",
    links: [
      { text: "Guardrails", href: "/guides/guardrails/" },
      { text: "Human Approval", href: "/guides/durable-hitl/" },
      { text: "Security Hardening", href: "/guides/security-hardening/" },
      { text: "Cost Tracking", href: "/features/cost-tracking/" },
    ],
  },
  {
    name: "Connect & Extend",
    overview: "/guides/connect-and-extend/",
    links: [
      { text: "Agent Skills", href: "/guides/agent-skills/" },
      { text: "Sub-Agents", href: "/guides/sub-agents/" },
      { text: "Serve over MCP", href: "/guides/serve-over-mcp/" },
      { text: "Gateway", href: "/features/gateway/" },
      { text: "Messaging Channels", href: "/guides/messaging-channels/" },
    ],
  },
  {
    name: "Ship to Production",
    overview: "/guides/ship-to-production/",
    links: [
      { text: "Production Checklist", href: "/guides/production-checklist/" },
      { text: "Deploying Agents", href: "/guides/deploying-agents/" },
      { text: "Durable Execution", href: "/guides/durable-execution/" },
      { text: "Resilience & Caching", href: "/features/resilience/" },
    ],
  },
  {
    name: "How It Works",
    overview: "/concepts/how-it-fits/",
    links: [
      { text: "How It Fits Together", href: "/concepts/how-it-fits/" },
      { text: "Architecture", href: "/concepts/architecture/" },
      { text: "Agent Lifecycle", href: "/concepts/agent-lifecycle/" },
    ],
  },
  {
    name: "Cookbook",
    overview: "/cookbook/",
    links: [
      { text: "Builder Stacks", href: "/cookbook/builder-stacks/" },
      { text: "Testing Agents", href: "/cookbook/testing-agents/" },
      { text: "Multi-Agent Patterns", href: "/cookbook/multi-agent-patterns/" },
      { text: "Local Agent with Ollama", href: "/cookbook/local-agent-ollama/" },
    ],
  },
  {
    name: "Help & More",
    overview: "/guides/help/",
    links: [
      { text: "Troubleshooting", href: "/guides/troubleshooting/" },
      { text: "FAQ", href: "/guides/faq/" },
      { text: "What's New", href: "/guides/whats-new/" },
    ],
  },
  {
    name: "Reference",
    overview: "/reference/",
    links: [
      { text: "Builder API", href: "/reference/builder-api/" },
      { text: "Configuration", href: "/reference/configuration/" },
      { text: "Builder Method Defaults", href: "/reference/builder-defaults/" },
      { text: "CLI Commands", href: "/reference/cli/" },
      { text: "rax run", href: "/reference/cli/run/" },
      { text: "Diagnose a Run", href: "/reference/cli/diagnose/" },
      { text: "Cheatsheet", href: "/reference/cheatsheet/" },
      { text: "Glossary", href: "/reference/glossary/" },
      { text: "Examples", href: "/guides/examples/" },
    ],
  },
];
