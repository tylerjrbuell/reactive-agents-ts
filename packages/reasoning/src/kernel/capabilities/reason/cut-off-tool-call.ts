/**
 * Think step — a reply cut off at the output budget inside a tool call.
 *
 * A provider reports `max_tokens` for a reply cut off at the output budget even
 * when it carries tool calls; the last call's arguments may be partial. Such a
 * call never runs and is never refused (it never enters the thread): the
 * max_output_tokens recovery in `normalize-think-response.ts` first re-runs the
 * iteration with the escalated output budget. When the escalated reply is cut
 * off again, the model gets this line instead of the prose "resume" message: a
 * tool call cannot be resumed mid-arguments, so it must send smaller calls.
 *
 * Trace 3861uq522ty49-cont-2f040d6c: five ~6 KB writes cut off at 2000 output
 * tokens were refused as "it had no arguments", which taught the model nothing.
 * Deterministic: tool names and the token count come from the reply.
 */

/**
 * The guidance line for a reply cut off before its tool arguments finished.
 *
 * @param toolNames - names of the reply's tool calls, in call order.
 * @param outputTokens - output tokens of the cut reply (the budget it hit).
 */
export function cutOffToolCallGuidance(toolNames: readonly string[], outputTokens: number): string {
  const names = [...new Set(toolNames)].join(", ");
  const at = outputTokens > 0 ? `at ${outputTokens} output tokens ` : "";
  return (
    `Your reply was cut off ${at}before the arguments of ${names} finished, so nothing ran. ` +
    "Write the content in smaller parts: split it across several calls, each well under that size."
  );
}
