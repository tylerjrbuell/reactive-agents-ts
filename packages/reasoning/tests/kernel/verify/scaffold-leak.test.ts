import { describe, it, expect } from "bun:test";
import { oversizeNotice } from "../../../src/kernel/capabilities/attend/tool-formatting.js";
import { detectScaffoldLeak } from "../../../src/kernel/capabilities/verify/scaffold-leak.js";

describe("detectScaffoldLeak", () => {
  it("flags [STORED:] scaffolding echoed as the answer", () => {
    const r = detectScaffoldLeak("[STORED: _tool_result_1] the data is above");
    expect(r.leaked).toBe(true);
    expect(r.reason).toContain("scaffolding");
  });
  it("flags _tool_result_N references", () => {
    expect(detectScaffoldLeak("See _tool_result_3 for details").leaked).toBe(true);
  });
  it("flags an echoed oversize notice", () => {
    const tools = new Set(["file-read", "recall"]);
    for (const path of [undefined, ".rax/runs/r/obs/_tool_result_2.txt"]) {
      const notice = oversizeNotice({ text: "x".repeat(5000), toolName: "crypto-price", key: "_tool_result_2", path, tools });
      expect(detectScaffoldLeak(notice!).leaked).toBe(true);
    }
  });
  it("passes clean prose", () => {
    expect(detectScaffoldLeak("Bitcoin is currently $62,578 USD.").leaked).toBe(false);
  });
});
