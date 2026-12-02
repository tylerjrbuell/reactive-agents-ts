/**
 * Slash commands for a chat composer, as pure data and rules. An app supplies its own command list
 * (names, summaries, argument hints, picker ids); this module owns what is the same everywhere:
 * how `/cmd args` is parsed, how the typed text ranks the list, which command an input names, and
 * whether a command still waits for an argument. No DOM, no framework, no request.
 */

/**
 * One command in an app's registry. `Name`, `Picker` and `Icon` narrow the strings when the app
 * wants its names type-checked; they default to plain strings.
 */
export interface SlashCommand<Name extends string = string, Picker extends string = string, Icon extends string = string> {
  /** The word after `/` (letters and dashes, lowercase). */
  readonly name: Name;
  /** Icon id, resolved by the host's icon registry. */
  readonly icon?: Icon;
  /** One line shown in the menu. */
  readonly summary: string;
  /** Argument hint shown in the menu, for example `<name>` (required) or `[number]` (optional). Absent: takes none. */
  readonly arg?: string;
  /** The command needs at least one message in the chat. */
  readonly needsTurns?: boolean;
  /** Second-level choices offered after the command and a space; the id says which list. */
  readonly picker?: Picker;
}

/** A slash input split into the command word and what follows it. */
export interface ParsedSlash {
  /** Text after the `/` up to the first space, lowercased. */
  readonly query: string;
  /** Everything after the first space, trimmed. */
  readonly arg: string;
  /** True once the user typed a space: they are past picking a command. */
  readonly hasArg: boolean;
}

/**
 * A slash input is a single line that starts with `/` followed by a command-shaped word
 * (letters and dashes). Anything else, such as `/usr/bin/env` or `/ 5 apples`, is an
 * ordinary message and must be sent as typed.
 */
export function parseSlash(input: string): ParsedSlash | null {
  if (!input.startsWith("/") || input.includes("\n")) return null;
  const body = input.slice(1);
  const space = body.search(/\s/);
  const word = (space === -1 ? body : body.slice(0, space)).toLowerCase();
  if (!/^[a-z-]*$/.test(word)) return null;
  if (space === -1) return { query: word, arg: "", hasArg: false };
  if (word === "") return null;
  return { query: word, arg: body.slice(space + 1).trim(), hasArg: true };
}

/** Commands matching the typed text: exact name first, then prefix matches, then substring, each in registry order. */
export function matchCommands<C extends SlashCommand>(commands: readonly C[], query: string): readonly C[] {
  if (query === "") return commands;
  const exact = commands.filter((c) => c.name === query);
  const prefix = commands.filter((c) => c.name !== query && c.name.startsWith(query));
  const rest = commands.filter((c) => !c.name.startsWith(query) && c.name.includes(query));
  return [...exact, ...prefix, ...rest];
}

/** The exact command named by the input, if any (what Enter executes). */
export function resolveCommand<C extends SlashCommand>(commands: readonly C[], parsed: ParsedSlash): C | undefined {
  return commands.find((c) => c.name === parsed.query);
}

/**
 * Whether the command cannot run without something after it: it has a picker, or its argument
 * hint is written as required (`<x>` or a quoted form such as `"<cron>" <prompt>`). Optional
 * hints (`[x]`) and no hint mean it runs as typed.
 */
export function commandWantsArg(command: Pick<SlashCommand, "arg" | "picker">): boolean {
  return command.picker !== undefined || command.arg?.startsWith("<") === true || command.arg?.startsWith('"') === true;
}

/** What to put in the input when a command is chosen from the menu: `/name`, plus a space when it waits for an argument. */
export function commandInsertText(command: Pick<SlashCommand, "name" | "arg" | "picker">): string {
  return commandWantsArg(command) ? `/${command.name} ` : `/${command.name}`;
}

/** Whether `query` (lowercased by the caller or not) appears in any of `parts`; an empty query matches everything. */
export function choiceMatches(query: string, ...parts: readonly string[]): boolean {
  const q = query.toLowerCase();
  return q === "" || parts.some((p) => p.toLowerCase().includes(q));
}

/** A command registry: the list plus the rules above bound to it. */
export interface SlashRegistry<C extends SlashCommand = SlashCommand> {
  readonly commands: readonly C[];
  /** `parseSlash`. */
  readonly parse: (input: string) => ParsedSlash | null;
  /** Commands matching the typed word, best first. */
  readonly match: (query: string) => readonly C[];
  /** The exact command named by a parsed input. */
  readonly resolve: (parsed: ParsedSlash) => C | undefined;
  /** The command with this name. */
  readonly find: (name: string) => C | undefined;
}

/** Bind a command list to the parse, match and resolve rules. The list is read as given; names must be unique. */
export function createSlashRegistry<C extends SlashCommand>(commands: readonly C[]): SlashRegistry<C> {
  return {
    commands,
    parse: parseSlash,
    match: (query) => matchCommands(commands, query),
    resolve: (parsed) => resolveCommand(commands, parsed),
    find: (name) => commands.find((c) => c.name === name),
  };
}
