import { describe, it, expect } from "bun:test";
import {
  filterToolsByAccess,
  buildSubAgentCharter,
  SUB_AGENT_DIRECTIVE,
  isReadOnlyMCPTool,
} from "../src/index.js";
import { classifyMCPToolMutation } from "../src/mcp/read-only-classification.js";

const def = (name: string, mutatesExternalState?: boolean, requiresApproval = false) => ({
  name,
  mutatesExternalState,
  requiresApproval,
});

describe("filterToolsByAccess", () => {
  const defs = [def("reader", false), def("writer", true), def("unannotated"), def("gated", false, true)];

  it("inherit keeps everything", () => {
    expect(filterToolsByAccess(defs, "inherit").map((d) => d.name)).toEqual([
      "reader",
      "writer",
      "unannotated",
      "gated",
    ]);
  });

  it("read-only keeps only positively read-only tools", () => {
    expect(filterToolsByAccess(defs, "read-only").map((d) => d.name)).toEqual(["reader"]);
  });

  it("MCP: trusted readOnlyHint kept; destructive, unannotated and untrusted excluded", () => {
    const trusted = { trustAnnotations: true };
    const mk = (name: string, ann?: { readOnlyHint?: boolean; destructiveHint?: boolean }, d = trusted) => ({
      name,
      requiresApproval: false,
      mutatesExternalState: classifyMCPToolMutation(d, name, ann),
    });
    const mcp = [
      mk("ro", { readOnlyHint: true }),
      mk("ro-destructive", { readOnlyHint: true, destructiveHint: true }),
      mk("none"),
      mk("ro-untrusted", { readOnlyHint: true }, {} as typeof trusted),
    ];
    expect(filterToolsByAccess(mcp, "read-only").map((d) => d.name)).toEqual(["ro"]);
  });

  it("MCP read-only eligibility allows provably read-only MCP tools and strictly blocks mutating/destructive ones", () => {
    const mcpDef = (
      name: string,
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean },
    ) => ({
      name,
      source: "mcp" as const,
      requiresApproval: false,
      ...(annotations ? { annotations } : {}),
    });

    const allowed = [
      mcpDef("reactive-agents-docs/list_docs"),
      mcpDef("airbnb/airbnb_search"),
      mcpDef("docs/custom_op", { readOnlyHint: true }),
      mcpDef("service/get_info"),
      mcpDef("service/describe_schema"),
      mcpDef("service/version"),
      mcpDef("service/browse_catalog"),
      mcpDef("service/fetch_page"),
      mcpDef("service/check_status"),
    ];

    const blocked = [
      mcpDef("github/delete_repo"),
      mcpDef("stripe/create_charge"),
      mcpDef("db/execute_sql"),
      mcpDef("fs/write_file"),
      mcpDef("svc/get_or_delete"),
      mcpDef("reactive-agents-docs/list_docs", { readOnlyHint: false }),
      mcpDef("reactive-agents-docs/list_docs", { readOnlyHint: true, destructiveHint: true }),
      mcpDef("svc/opaque_action"),
      mcpDef("airbnb/book_listing"),
      mcpDef("airbnb/reserve_room"),
      mcpDef("stripe/pay_invoice"),
      mcpDef("runner/eval_code"),
      mcpDef("db/run_query"),
      mcpDef("config/set_flag"),
      mcpDef("db/drop_table"),
      mcpDef("db/insert_row"),
      mcpDef("crm/modify_record"),
      mcpDef("mail/send_message"),
    ];

    for (const tool of allowed) {
      expect(isReadOnlyMCPTool(tool)).toBe(true);
    }
    for (const tool of blocked) {
      expect(isReadOnlyMCPTool(tool)).toBe(false);
    }

    const filtered = filterToolsByAccess([...allowed, ...blocked], "read-only").map((d) => d.name);
    expect(filtered).toEqual(allowed.map((d) => d.name));
  });
});

describe("buildSubAgentCharter", () => {
  const base = {
    parentName: "researcher",
    parentTask: "write the Notion page",
    childTask: "find the data",
    toolNames: ["web-search", "http-get"],
    access: "read-only" as const,
    steerable: false,
  };

  it("states delegate role, tools, protocol, BLOCKED line; <=15 lines", () => {
    const c = buildSubAgentCharter(base);
    expect(c).toContain("delegate of parent agent");
    expect(c).toContain("returned to the parent as a tool result");
    expect(c).toContain("web-search, http-get");
    expect(c).toContain("read-only");
    expect(c).toContain("FINAL ANSWER:");
    expect(c).toContain("BLOCKED:");
    expect(c).toContain("find the data");
    expect(c.split("\n").length).toBeLessThanOrEqual(15);
  });

  it("steering line only when steerable", () => {
    expect(buildSubAgentCharter(base)).not.toContain("guidance mid-run");
    expect(buildSubAgentCharter({ ...base, steerable: true })).toContain("guidance mid-run");
  });

  it("inherit access does not claim read-only; empty tools shown", () => {
    const c = buildSubAgentCharter({ ...base, access: "inherit", toolNames: [] });
    expect(c).not.toContain("tools are read-only");
    expect(c).toContain("(none)");
  });

  it("SUB_AGENT_DIRECTIVE unchanged", () => {
    expect(SUB_AGENT_DIRECTIVE.startsWith("You are a focused sub-agent.")).toBe(true);
    expect(SUB_AGENT_DIRECTIVE).toContain("Do not ask follow-up questions.");
  });
});
