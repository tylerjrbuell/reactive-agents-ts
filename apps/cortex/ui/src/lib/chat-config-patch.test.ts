import { describe, expect, test } from "bun:test";
import { addDocumentPatch, pinnedSkills, pinSkillsPatch, removeDocumentPatch, scansWorkspaceSkills, toggleSkillPatch, toggleWorkspaceSkillsPatch } from "./chat-config-patch.js";

const skill = { name: "tdd", description: "", source: "workspace" as const, root: "/ws/.agents/skills" };

describe("chat config patches", () => {
  test("a pin is the skill's name: no scan root is written, other settings are kept", () => {
    const pinned = toggleSkillPatch({}, skill).skills;
    expect(pinned).toEqual({ paths: [], activate: ["tdd"] });
    const again = toggleSkillPatch({ skills: { paths: ["/extra"], activate: ["tdd"], global: true } }, { name: "other" }).skills;
    expect(again).toEqual({ paths: ["/extra"], activate: ["tdd", "other"], global: true });
    const unpinned = toggleSkillPatch({ skills: pinned }, skill).skills;
    expect(unpinned).toEqual({ paths: [] });
    expect(pinnedSkills({ skills: unpinned })).toEqual([]);
  });

  test("pinSkillsPatch pins every name and keeps other skills settings", () => {
    const patch = pinSkillsPatch({ skills: { paths: ["/extra"], activate: ["a"], global: true } }, ["b", "c"]);
    expect(patch.skills).toEqual({ paths: ["/extra"], activate: ["a", "b", "c"], global: true });
  });

  test("documents dedupe by source and remove by source", () => {
    const one = addDocumentPatch({}, " ./notes.md ")!;
    expect(one.documents).toEqual([{ source: "./notes.md" }]);
    expect(addDocumentPatch({ documents: one.documents }, "./notes.md")).toBeNull();
    expect(addDocumentPatch({}, "  ")).toBeNull();
    expect(removeDocumentPatch({ documents: one.documents }, "./notes.md").documents).toEqual([]);
  });
});

describe("workspace skill folders toggle", () => {
  test("on by default; the toggle writes workspace: false and back, keeping paths, pins and global", () => {
    expect(scansWorkspaceSkills({})).toBe(true);
    const off = toggleWorkspaceSkillsPatch({ skills: { paths: ["/x"], activate: ["a"], global: true } }).skills;
    expect(off).toEqual({ paths: ["/x"], activate: ["a"], global: true, workspace: false });
    expect(scansWorkspaceSkills({ skills: off })).toBe(false);
    expect(toggleWorkspaceSkillsPatch({ skills: off }).skills).toEqual({ paths: ["/x"], activate: ["a"], global: true });
  });
  test("pinning keeps workspace: false", () => {
    expect(toggleSkillPatch({ skills: { paths: [], workspace: false } }, skill).skills).toEqual({ paths: [], activate: ["tdd"], workspace: false });
  });
});
