/**
 * Verify capability: what an executor tool can run, read from its definition.
 *
 * The exit gate's correction turn for an unverified execution claim
 * (loop/unverified-execution-claim.ts) asked the model to "run the check" with
 * no word on what the run's executors accept. On rw-7 the only executor was a
 * code runner for JavaScript/TypeScript or Python that runs no shell commands;
 * qwen3:14b spent the correction turn's first call sending `bun test` to it as
 * `language: "shell"`, which was refused (2026-12-02 H3 claim-correction
 * report, finding 3).
 *
 * This reads the tool's definition (name words, parameter names, the values a
 * language parameter accepts, and a plain "no shell commands" statement), never
 * a tool list, so the guidance can name what each executor runs and say plainly
 * when none of them can run a command. Unknown stays unknown: a definition that
 * says nothing either way is not read as "cannot".
 *
 * Pure, deterministic, no LLM.
 */
import { tokenizeToolName } from "@reactive-agents/tools";
import type { ToolSchema } from "../attend/tool-formatting.js";

/** The parts of a tool definition this reads. */
export type ExecutorDefinition = Pick<ToolSchema, "name" | "description" | "parameters">;

/** What one executor tool can run, as far as its definition says. */
export interface ExecutorReach {
  readonly name: string;
  /**
   * `true`: the tool runs commands (a shell or terminal, a `command` parameter,
   * a shell language) or runs tests or a build itself. `false`: the definition
   * says it runs no shell commands. `undefined`: the definition does not say.
   */
  readonly runsCommands: boolean | undefined;
  /** Values the tool's language parameter accepts, lower case (empty when it has none or none could be read). */
  readonly languages: readonly string[];
}

/** Name words of a tool that runs commands, or runs tests or a build itself. */
const COMMAND_NAME_WORDS: ReadonlySet<string> = new Set([
  "shell", "terminal", "bash", "sh", "cmd", "command", "test", "tests", "build", "compile",
]);
const COMMAND_PARAM = /^(?:command|commands|cmd)$/i;
const LANGUAGE_PARAM = /^(?:language|lang)$/i;
const SHELL_LANGUAGES: ReadonlySet<string> = new Set(["shell", "bash", "sh", "zsh", "powershell", "cmd"]);
/** The definition says plainly that it runs no shell commands. */
const NO_COMMANDS =
  /\bno shell commands?\b|\b(?:does not|doesn't|cannot|can't|will not|won't) (?:run|execute|accept) shell commands?\b|\bshell commands? (?:are|is) (?:not supported|rejected)\b/i;
/** A quoted single word in a parameter description: `'python'`, `"javascript"`, a backticked `bash`. */
const QUOTED_WORD = /['"`]([a-z][a-z0-9+#._-]*)['"`]/gi;

/** Values a language parameter accepts: its `enum`, else the quoted words of its description. */
function languageValues(p: ExecutorDefinition["parameters"][number]): readonly string[] {
  const raw = p.enum !== undefined && p.enum.length > 0 ? p.enum : [...(p.description ?? "").matchAll(QUOTED_WORD)].map((m) => m[1] ?? "");
  return [...new Set(raw.map((v) => v.toLowerCase()).filter((v) => v.length > 0))];
}

/** What the executor in `def` can run (see the file header). */
export function executorReach(def: ExecutorDefinition): ExecutorReach {
  const languageParam = def.parameters.find((p) => LANGUAGE_PARAM.test(p.name));
  const languages = languageParam === undefined ? [] : languageValues(languageParam);
  const texts = [def.description, ...def.parameters.map((p) => p.description ?? "")];
  const commandSignal =
    tokenizeToolName(def.name).some((w) => COMMAND_NAME_WORDS.has(w)) ||
    def.parameters.some((p) => COMMAND_PARAM.test(p.name)) ||
    languages.some((l) => SHELL_LANGUAGES.has(l));
  const runsCommands = texts.some((t) => NO_COMMANDS.test(t)) ? false : commandSignal ? true : undefined;
  return { name: def.name, runsCommands, languages };
}

/** One executor's limit in plain words: "`code-execute` runs javascript, typescript or python code, not commands". */
export function describeExecutorLimit(reach: ExecutorReach): string {
  const langs = reach.languages.filter((l) => !SHELL_LANGUAGES.has(l));
  if (langs.length === 0) return `\`${reach.name}\` does not run commands`;
  const list = langs.length === 1 ? langs[0]! : `${langs.slice(0, -1).join(", ")} or ${langs.at(-1)!}`;
  return `\`${reach.name}\` runs ${list} code, not commands`;
}
