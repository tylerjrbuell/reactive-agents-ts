/**
 * types/shell-result.ts: the result of a shell command that ran, and the one
 * function that turns it into the text a model and a UI read.
 *
 * `shell-execute` produces the result, the kernel sends the rendered text to
 * the model, and a UI splits that text back into stdout, stderr and exit code.
 * The rendered text is therefore a contract between packages that do not import
 * each other. `packages/core/tests/fixtures/shell-result-cases.json` pins it:
 * core tests the renderer against it, and a parser must be tested against the
 * same file.
 *
 * Pure and browser-safe (no `node:` imports).
 */

/**
 * The outcome of a shell command that ran, whatever its exit code.
 *
 * A call that was refused before it ran, or that only started a background
 * process, has no exit code and is not a `ShellResult`.
 */
export interface ShellResult {
  /** Standard output, cut to the tool's output limit when `truncated` is true. Empty when the command printed none. */
  readonly output: string;
  /** Standard error, cut to the tool's output limit when `stderrTruncated` is true. Empty when the command printed none. */
  readonly stderr: string;
  /** Exit code of the process. After a timeout it reflects the kill, not the command. */
  readonly exitCode: number;
  /** True when `output` was cut; `fullOutput` then holds the whole text if the tool kept it. */
  readonly truncated: boolean;
  /** Whether the tool counts the command as executed. Absent when the producer does not report it. */
  readonly executed?: boolean;
  /** The whole standard output. Absent when `output` is already complete, or the tool did not keep the rest. */
  readonly fullOutput?: string;
  /** The whole standard error. Absent when `stderr` is already complete, or the tool did not keep the rest. */
  readonly fullStderr?: string;
  /** True when `stderr` was cut. Absent when the producer does not report it. */
  readonly stderrTruncated?: boolean;
  /** True when the command ran past its time limit and was killed, so its output is partial. Absent otherwise. */
  readonly timedOut?: boolean;
  /** A remark from the tool about the run, for example that it timed out. Absent when there is nothing to add. */
  readonly note?: string;
}

const isBlank = (text: string): boolean => text.trim().length === 0;

/**
 * Render a shell result as text.
 *
 * Sections, in this order, joined by one blank line (`\n\n`):
 *
 * 1. stdout, or `(no output)` when stdout and stderr are both blank
 * 2. `[stderr]\n<stderr>`, when stderr is not blank
 * 3. `[note]\n<note>`, when there is a note
 * 4. `[exit code N]`
 *
 * Exit code 0 with stdout and nothing else is the exception: it renders as
 * stdout alone, with no tag. `fullOutput` and `fullStderr` are used when
 * present. Section text is never trimmed or escaped.
 *
 * **Reading the text back.** Work from the end; the last marker wins:
 *
 * 1. If the text does not end exactly with `\n\n[exit code N]`, all of it is
 *    stdout. Otherwise remove that tag.
 * 2. The last `[stderr]\n` that starts the text or follows `\n\n` starts stderr.
 * 3. The last `[note]\n` that starts the text or follows `\n\n` starts the
 *    note, but only when no stderr marker comes after it.
 * 4. The rest is stdout. If it is exactly `(no output)` and there is no stderr,
 *    stdout is empty.
 *
 * A marker inside stdout is therefore read as stdout when real stderr follows
 * it, when no exit code tag ends the text, or when no blank line precedes it.
 *
 * **Cases the text cannot tell apart**, because two results render the same:
 *
 * - stdout that ends in `\n\n[exit code N]` with exit code 0, and the same
 *   output without that ending from a command that exited with a non-zero N
 *   (an `[exit code 0]` ending is misread too: it is taken for the tag)
 * - stdout that contains a `[stderr]` section, with an exit code tag and no
 *   real stderr
 * - stdout that contains a `[note]` section, with an exit code tag and neither
 *   real stderr nor a real note
 * - stderr that contains a `[stderr]` section, or a `[note]` section when there
 *   is no real note
 * - stdout that is exactly `(no output)`, and no output, when stderr is blank
 *   and the exit code tag is present
 *
 * A reader that needs certainty must use the `ShellResult`, not the text.
 *
 * @example
 * renderShellResult({ output: "hi\n", stderr: "", exitCode: 0, truncated: false });
 * // "hi\n"
 * renderShellResult({ output: "", stderr: "boom", exitCode: 1, truncated: false });
 * // "[stderr]\nboom\n\n[exit code 1]"
 */
export function renderShellResult(result: ShellResult): string {
  const stdout = result.fullOutput ?? result.output;
  const stderr = result.fullStderr ?? result.stderr;
  const note = result.note ?? "";
  const hasStdout = !isBlank(stdout);
  const hasStderr = !isBlank(stderr);
  const hasNote = !isBlank(note);

  if (hasStdout && !hasStderr && !hasNote && result.exitCode === 0) return stdout;

  const sections: string[] = [];
  if (hasStdout) sections.push(stdout);
  if (hasStderr) sections.push(`[stderr]\n${stderr}`);
  if (!hasStdout && !hasStderr) sections.push("(no output)");
  if (hasNote) sections.push(`[note]\n${note}`);
  sections.push(`[exit code ${result.exitCode}]`);
  return sections.join("\n\n");
}
