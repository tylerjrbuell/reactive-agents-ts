/**
 * Seeds the running demo Cortex through its HTTP API: MCP servers (two connect, one fails, one wants a sign-in) and the
 * channels hub. Runs after the server is up; the chat states are seeded before it (seed.ts).
 */
import { resolve } from "node:path";
import { demoApi, seedMcpServers } from "./seed-mcp.js";

if (!process.env.DEMO_DIR) throw new Error("DEMO_DIR is required");
const demoDir = resolve(process.env.DEMO_DIR);
const base = `http://127.0.0.1:${process.env.DEMO_PORT ?? "4399"}`;
const out: Record<string, string> = {};
const api = demoApi(base);

// 3. Tools Lab: two MCP servers that connect (a local fake over stdio), one that fails and one that wants an OAuth sign-in.
await seedMcpServers(api, demoDir, out);
// 4. Channels hub: three channels, saved agent, routes. No credentials, no network.
const agent = await api("POST", "/api/agents", { name: "Support agent", type: "ad-hoc", config: { provider: "test", model: "demo-model" } });
const agentId = String(agent.json["agentId"]);
// Telegram and Signal are saved switched off: they would need a real token or account and a network call.
// The webhook channel needs neither (a generated signing secret, inbound only), so the hub itself runs.
const channels = [
  { kind: "webhook", label: "Deploy hook", enabled: true, settings: { ingressPort: 4401, route: "/hooks/deploy" } },
  { kind: "telegram", label: "Support (Telegram)", enabled: false },
  { kind: "signal", label: "On-call (Signal)", enabled: false },
] as const;
for (const c of channels) {
  const made = await api("POST", "/api/channels", c);
  const channelId = String(made.json["id"]);
  if (c.kind === "webhook") await api("POST", `/api/channels/${channelId}/webhook-secret`);
  const route = await api("POST", "/api/channels/routes", {
    route: { id: `route-${c.kind}`, match: { channelId }, target: { agentId } },
  });
  out[`channel:${c.kind}`] = `${made.status}/${route.status}`;
}

console.log(JSON.stringify(out, null, 2));
