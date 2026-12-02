import { describe, expect, test } from "bun:test";
import {
  choiceMatches,
  commandInsertText,
  commandWantsArg,
  createSlashRegistry,
  matchCommands,
  parseSlash,
  resolveCommand,
  type SlashCommand,
} from "../src/composer/slash-commands.js";

const COMMANDS: readonly SlashCommand[] = [
  { name: "clear", summary: "Clear", needsTurns: true },
  { name: "go", summary: "Alias" },
  { name: "goal", summary: "Pursue", arg: "<objective>" },
  { name: "model", summary: "Switch", arg: "[model]", picker: "model" },
  { name: "export", summary: "Download", arg: "[md|json]" },
  { name: "schedule", summary: "Cron", arg: '"<cron>" <prompt>' },
  { name: "rename", summary: "Rename", arg: "<name>" },
];

describe("parseSlash", () => {
  test("only a single-line leading slash with a command-shaped word is a command", () => {
    expect(parseSlash("hello")).toBeNull();
    expect(parseSlash("/clear\nmore")).toBeNull();
    expect(parseSlash("/")).toEqual({ query: "", arg: "", hasArg: false });
    expect(parseSlash("/usr/bin/env")).toBeNull();
    expect(parseSlash("/ 5 apples")).toBeNull();
    expect(parseSlash("/Compact 3")).toEqual({ query: "compact", arg: "3", hasArg: true });
    expect(parseSlash("/model  gpt 4 ")).toEqual({ query: "model", arg: "gpt 4", hasArg: true });
  });
});

describe("matchCommands and resolveCommand", () => {
  test("exact first, then prefix, then substring, each in registry order", () => {
    expect(matchCommands(COMMANDS, "go").map((c) => c.name)).toEqual(["go", "goal"]);
    expect(matchCommands(COMMANDS, "o").map((c) => c.name)).toEqual(["go", "goal", "model", "export"]);
    expect(matchCommands(COMMANDS, "zzz")).toEqual([]);
    expect(matchCommands(COMMANDS, "")).toBe(COMMANDS);
  });
  test("resolve is exact", () => {
    expect(resolveCommand(COMMANDS, { query: "clear", arg: "", hasArg: false })?.name).toBe("clear");
    expect(resolveCommand(COMMANDS, { query: "cle", arg: "", hasArg: false })).toBeUndefined();
  });
});

describe("argument rules", () => {
  test("a picker, a required hint or a quoted hint waits for an argument; optional or no hint does not", () => {
    expect(commandWantsArg(COMMANDS[3]!)).toBe(true); // picker
    expect(commandWantsArg(COMMANDS[2]!)).toBe(true); // <objective>
    expect(commandWantsArg(COMMANDS[5]!)).toBe(true); // "<cron>" <prompt>
    expect(commandWantsArg(COMMANDS[6]!)).toBe(true); // <name>
    expect(commandWantsArg(COMMANDS[4]!)).toBe(false); // [md|json]
    expect(commandWantsArg(COMMANDS[0]!)).toBe(false);
  });
  test("insert text adds the space only when an argument is expected", () => {
    expect(commandInsertText(COMMANDS[0]!)).toBe("/clear");
    expect(commandInsertText(COMMANDS[3]!)).toBe("/model ");
  });
  test("choiceMatches is a case-insensitive substring over any part; empty matches all", () => {
    expect(choiceMatches("", "x")).toBe(true);
    expect(choiceMatches("GPT", "openai", "gpt-4o")).toBe(true);
    expect(choiceMatches("claude", "openai", "gpt-4o")).toBe(false);
  });
});

describe("createSlashRegistry", () => {
  const reg = createSlashRegistry(COMMANDS);
  test("binds the rules to the list", () => {
    expect(reg.commands).toBe(COMMANDS);
    expect(reg.match("go").map((c) => c.name)).toEqual(["go", "goal"]);
    expect(reg.resolve(reg.parse("/clear")!)?.name).toBe("clear");
    expect(reg.find("rename")?.arg).toBe("<name>");
    expect(reg.find("nope")).toBeUndefined();
  });
});
