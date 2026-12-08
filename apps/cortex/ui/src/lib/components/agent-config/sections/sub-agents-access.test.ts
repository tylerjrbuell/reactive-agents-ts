/** Server-render pins: the Sub-agents section shows tool access for spawn and for named local sub-agents, reflecting the config. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderComponent } from "../../kit/test-render.js";
import { defaultConfig } from "$lib/types/agent-config.js";

const file = join(import.meta.dir, "SubAgentsSection.svelte");
const markup = (html: string): string => html.replace(/<!--[^]*?-->/g, "");
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const props =(config: ReturnType<typeof defaultConfig>) => ({ config, open: true, onToggle: () => {} });

describe("SubAgentsSection tool access", () => {
  test("spawn access select shows only when spawning is on, and reflects read-only", async () => {
    const off = markup(await renderComponent(file, props(defaultConfig())));
    expect(off).not.toContain('id="dyn-sub-access"');
    const config = { ...defaultConfig(), dynamicSubAgents: { enabled: true, maxIterations: 8, tools: { access: "read-only" as const } } };
    const html = markup(await renderComponent(file, props(config)));
    expect(html).toContain('id="dyn-sub-access"');
    expect(text(html)).toContain("Read-only");
    expect(html).toContain("tools known not to mutate external state");
    expect(html).not.toMatch(/id="dyn-sub-charter"[^>]*checked/);
    const withCharter = markup(await renderComponent(file, props({ ...config, dynamicSubAgents: { ...config.dynamicSubAgents, charter: true } })));
    expect(withCharter).toMatch(/id="dyn-sub-charter"[^>]*checked/);
  });

  test("a local sub-agent exposes its own access select", async () => {
    const config = {
      ...defaultConfig(),
      agentTools: [{ kind: "local" as const, toolName: "r", agent: { name: "R", access: "read-only" as const } }],
    };
    const html = markup(await renderComponent(file, props(config)));
    expect(html).toContain('id="subagent-l-0-access"');
    expect(html).toMatch(/id="subagent-l-0-access"[^]*?Read-only/);
    const inherit = markup(await renderComponent(file, props({ ...config, agentTools: [{ kind: "local", toolName: "r", agent: { name: "R" } }] })));
    expect(inherit).toMatch(/id="subagent-l-0-access"[^]*?Inherit/);
  });
});
