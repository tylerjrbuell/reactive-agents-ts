import { describe, expect, it } from "bun:test";
import { builderToolPicks, shellPresetPicks } from "./builder-tool-picks.js";

describe("builderToolPicks", () => {
  const catalog = [
    { kind: "built-in", name: "web-search" },
    { kind: "meta", name: "recall" },
    { kind: "meta", name: "find" },
    { kind: "built-in", name: "file-read", displayName: "File read" },
    { kind: "built-in", name: "crypto-price", disabled: true },
    { kind: "mcp", name: "github/list" },
  ];

  it("offers built-in tools only, so meta-tools like recall appear only in Meta tools", () => {
    const ids = builderToolPicks(catalog, {}).map((p) => p.id);
    expect(ids).toEqual(["file-read", "web-search"]);
    expect(ids).not.toContain("recall");
  });

  it("offers each shell toolset by its own name, labelled with the programs it runs", () => {
    const picks = shellPresetPicks({ git: ["git", "gh"], workspace: ["gws"] });
    expect(picks).toEqual([
      { id: "git", label: "git (git · gh via shell)", icon: "shell" },
      { id: "workspace", label: "workspace (gws via shell)", icon: "shell" },
    ]);
    expect(picks.map((p) => p.id)).not.toContain("shell-execute");
  });

  it("renders a compact single-line label (<= 30 chars) for large presets like coding and moves full commands to tooltip", () => {
    const codingCommands = [
      "git", "ls", "cat", "grep", "find", "echo", "printf", "mkdir", "cp", "mv",
      "touch", "wc", "head", "tail", "sort", "uniq", "cut", "tr", "tee", "diff",
      "sed", "awk", "jq", "pwd", "date", "which", "basename", "dirname", "test",
      "true", "false", "seq", "gzip", "gunzip", "zip", "unzip", "gh",
    ];
    const picks = shellPresetPicks({
      coding: codingCommands,
      git: ["git", "gh"],
      ops: ["kubectl", "helm", "terraform", "aws", "gcloud"],
    });
    const coding = picks.find((p) => p.id === "coding");
    expect(coding?.label).toBe("coding (files + shell)");
    expect(coding!.label.length).toBeLessThanOrEqual(30);
    expect(coding?.label).not.toContain("awk");
    expect(coding?.tooltip).toContain("git · ls · cat");
    expect(coding?.tooltip).toContain("gh via shell");

    const ops = picks.find((p) => p.id === "ops");
    expect(ops?.label).toBe("ops (5 cmds via shell)");
    expect(ops!.label.length).toBeLessThanOrEqual(30);
    expect(ops?.tooltip).toContain("kubectl · helm");
  });

  it("uses the kit icon map with a generic tool fallback", () => {
    const picks = builderToolPicks(catalog, { "web-search": "search" });
    expect(picks.find((p) => p.id === "web-search")?.icon).toBe("search");
    expect(picks.find((p) => p.id === "file-read")?.icon).toBe("tool");
    expect(builderToolPicks(catalog).find((p) => p.id === "file-read")?.icon).toBe("file");
  });
});
