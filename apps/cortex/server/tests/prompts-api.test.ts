import { describe, it, expect } from "bun:test";
import { Elysia } from "elysia";
import { openDatabase } from "../db/schema.js";
import { promptRouter } from "../api/prompts.js";

const makeApp = () => new Elysia().use(promptRouter(openDatabase(":memory:")));
const BASE = "http://localhost/api/prompts";

const send = (method: string, path: string, body?: unknown) =>
  new Request(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

type Listed = Array<{ id: number; attachments: unknown }>;

describe("/api/prompts attachments", () => {
  it("creates, reads and patches a prompt with attached tools; a PATCH without them keeps them", async () => {
    const app = makeApp();
    const created = await app.handle(
      send("POST", "", { name: "R", body: "Go", attachments: { tools: ["web-search", "git"], mcpServerIds: ["s1"] } }),
    );
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: number };

    const read = async () => (await (await app.handle(send("GET", ""))).json()) as Listed;
    expect((await read())[0]?.attachments).toEqual({ tools: ["web-search", "git"], mcpServerIds: ["s1"] });

    await app.handle(send("PATCH", `/${id}`, { name: "R2", body: "Go" }));
    expect((await read())[0]?.attachments).toEqual({ tools: ["web-search", "git"], mcpServerIds: ["s1"] });

    await app.handle(send("PATCH", `/${id}`, { name: "R2", body: "Go", attachments: { tools: [], mcpServerIds: [] } }));
    expect((await read())[0]?.attachments).toEqual({ tools: [], mcpServerIds: [] });
  });

  it("round-trips run hints through POST and PATCH", async () => {
    const app = makeApp();
    const hints = { strategy: "reactive", provider: "ollama", model: "qwen3:4b", workspace: "/tmp/w", skills: { paths: ["./s"], activate: ["review"] } };
    const created = await app.handle(send("POST", "", { name: "R", body: "Go", attachments: { tools: ["git"], ...hints } }));
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: number };
    const read = async () => (await (await app.handle(send("GET", ""))).json()) as Listed;
    expect((await read())[0]?.attachments).toEqual({ tools: ["git"], mcpServerIds: [], ...hints });
    await app.handle(send("PATCH", `/${id}`, { name: "R", body: "Go", attachments: { strategy: "plan-execute-reflect" } }));
    expect((await read())[0]?.attachments).toEqual({ tools: [], mcpServerIds: [], strategy: "plan-execute-reflect" });
  });

  it("a prompt created with no attachments reads as none", async () => {
    const app = makeApp();
    await app.handle(send("POST", "", { body: "Plain" }));
    const list = (await (await app.handle(send("GET", ""))).json()) as Listed;
    expect(list[0]?.attachments).toEqual({ tools: [], mcpServerIds: [] });
  });
});
