import { describe, expect, test } from "bun:test";
import {
  bodyStats,
  closeAction,
  draftFromPrompt,
  draftToInput,
  emptyDraft,
  isDirty,
  isSaveShortcut,
  tagsOf,
  validateDraft,
  type PromptDraft,
} from "./prompt-editor-state.js";
import type { StoredPrompt } from "./stores/prompt-store.js";

const stored = (over: Partial<StoredPrompt> = {}): StoredPrompt => ({
  id: 7,
  name: "Release notes",
  body: "Write notes for {{version}}",
  type: "task",
  tags: JSON.stringify(["release", "docs"]),
  attachments: { tools: ["web"], mcpServerIds: [], strategy: "plan-execute-reflect" },
  createdAt: 1,
  updatedAt: 2,
  ...over,
});

describe("draft model", () => {
  test("a new draft is empty with the given type and no attachments", () => {
    expect(emptyDraft("persona")).toEqual({ name: "", type: "persona", body: "", tags: "", attachments: { tools: [], mcpServerIds: [] } });
    expect(emptyDraft().type).toBe("snippet");
  });

  test("a stored prompt becomes a draft: tags joined, attachments normalised", () => {
    const d = draftFromPrompt(stored());
    expect(d.tags).toBe("release, docs");
    expect(d.attachments.strategy).toBe("plan-execute-reflect");
    expect(d.name).toBe("Release notes");
  });

  test("tagsOf reads malformed or non-string tags as none", () => {
    expect(tagsOf("not json")).toEqual([]);
    expect(tagsOf('{"a":1}')).toEqual([]);
    expect(tagsOf('["a",3,"b"]')).toEqual(["a", "b"]);
  });

  test("draftToInput trims, splits tags and keeps attachments", () => {
    const d: PromptDraft = { ...emptyDraft("task"), name: "  N ", body: "  body \n", tags: "a, , b ", attachments: { tools: ["git"], mcpServerIds: ["s1"] } };
    expect(draftToInput(d)).toEqual({ name: "N", body: "body", type: "task", tags: ["a", "b"], attachments: { tools: ["git"], mcpServerIds: ["s1"] } });
  });
});

describe("dirty detection", () => {
  test("a freshly opened draft is clean", () => {
    const base = draftFromPrompt(stored());
    expect(isDirty(draftFromPrompt(stored()), base)).toBe(false);
  });

  test("any field change is dirty, and putting it back is clean again", () => {
    const base = draftFromPrompt(stored());
    expect(isDirty({ ...base, name: "x" }, base)).toBe(true);
    expect(isDirty({ ...base, body: base.body + " " }, base)).toBe(true);
    expect(isDirty({ ...base, type: "system" }, base)).toBe(true);
    expect(isDirty({ ...base, tags: "release" }, base)).toBe(true);
    expect(isDirty({ ...base, attachments: { ...base.attachments, tools: [] } }, base)).toBe(true);
    expect(isDirty({ ...base, attachments: { ...base.attachments, workspace: "/w" } }, base)).toBe(true);
    expect(isDirty({ ...base, name: "x" }, { ...base, name: "x" })).toBe(false);
  });

  test("an attachment toggled on and off is not dirty", () => {
    const base = emptyDraft();
    expect(isDirty({ ...base, attachments: { tools: [], mcpServerIds: [] } }, base)).toBe(false);
  });
});

describe("validation", () => {
  test("empty name and empty body are reported at their fields", () => {
    expect(validateDraft(emptyDraft())).toEqual({ name: "Give the prompt a name.", body: "Write the prompt text." });
  });

  test("whitespace-only counts as empty", () => {
    const d = { ...emptyDraft(), name: "  ", body: "\n " };
    expect(Object.keys(validateDraft(d)).sort()).toEqual(["body", "name"]);
  });

  test("a complete draft has no errors", () => {
    expect(validateDraft({ ...emptyDraft(), name: "n", body: "b" })).toEqual({});
  });
});

describe("body stats", () => {
  test("counts characters, estimates tokens with the shared estimator and lists variables once, in order", () => {
    const body = "Hi {{name}}, {{ topic }} and {{name}} {{secret.key}}";
    const s = bodyStats(body);
    expect(s.variables).toEqual(["name", "topic"]);
    expect(s.chars).toBe(body.length);
    expect(s.tokens).toBe(Math.ceil(body.length / 4));
  });

  test("empty body is zero", () => {
    expect(bodyStats("")).toEqual({ chars: 0, tokens: 0, variables: [] });
  });
});

describe("close guard and shortcut", () => {
  test("a clean editor closes at once; a dirty one asks; a saving one never closes", () => {
    expect(closeAction(false, false)).toBe("close");
    expect(closeAction(true, false)).toBe("confirm");
    expect(closeAction(true, true)).toBe("ignore");
    expect(closeAction(false, true)).toBe("ignore");
  });

  test("Cmd+Enter and Ctrl+Enter save; plain Enter and other keys do not", () => {
    expect(isSaveShortcut({ key: "Enter", metaKey: true, ctrlKey: false })).toBe(true);
    expect(isSaveShortcut({ key: "Enter", metaKey: false, ctrlKey: true })).toBe(true);
    expect(isSaveShortcut({ key: "Enter", metaKey: false, ctrlKey: false })).toBe(false);
    expect(isSaveShortcut({ key: "s", metaKey: true, ctrlKey: false })).toBe(false);
  });
});
