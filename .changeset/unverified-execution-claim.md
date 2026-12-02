---
"@reactive-agents/reasoning": patch
---

A final answer can claim an execution result that nothing in the run observed, such as "all tests pass", "the build succeeded", "`bun test` exits 0" or "the script ran successfully". Such a run now gets one chance to correct the claim, and if the claim stays it ends as a `partial` result, never as success.

**When it applies.** The claim counts as unverified when the run had an executor tool on its tool surface or tried one, and no executor call succeeded. An executor tool is one whose name says it runs something, such as `code-execute`, `shell-execute` or `run_tests`.

**What happens:**

1. **Correction turn.** On the first unverified claim, the exit gate refuses the exit once and names the claim. It tells the model to either run the check so the result backs the claim, or remove the claim and say plainly that it was not verified. This applies to the model's own final answer and to a guard's early stop, as long as an iteration is left.
2. **Partial.** If the next answer still makes the claim, the run ends `partial`. The same happens at once when no iteration is left. The answer ships with the line `Unfinished: unverified claim: "<claim>"`. A short answer also ships as `partial`, never `failed`.
3. **Cost.** The correction turn counts as one model-answer denial, so this check adds at most one extra model call per run.

**Runs that are untouched:**

- a run with any successful executor call;
- a run with no executor tool on its surface and none tried;
- an answer that says it could not run or verify the result.

**Related changes:**

- The terminal verifier's `output-not-unbacked-action-claim` check also rejects these answers.
- Each step records a `guard-fired` event with guard `unverified_execution_claim` and cause `claimed-execution-unobserved`. Its `metadata.resolution` is one of:
  - `correction-turn` (outcome `block`);
  - `corrected` (outcome `pass`): the model removed or backed the claim;
  - `shipped-partial` (outcome `terminate`).
- `.withFabricationGuard("off")` turns the check off.
