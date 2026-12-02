---
"@reactive-agents/reasoning": patch
---

Three fixes to the exit gate's rule for an unverified execution claim, an answer that claims a result such as "all tests pass" that no run observation backs.

**1. Another exit ends the run before the model answers the correction turn.** A guard (such as the dispatcher early stop) or the iteration cap can end the run in the same iteration as the correction turn, before the model has answered it.

- The claim now joins that exit's outstanding list, even when the exit's own deliverable does not contain it.
- A handoff then names it in its `Unfinished:` list (`unverified claim: "<claim>"`), and the run never ends as success.
- The `guard-fired` event now reads `resolution: "preempted"` (outcome `terminate`, with `endedBy`). Before, it read `corrected`, `how: removed`, while the shipped output still carried the claim.
- `corrected` is now recorded only in two cases: a model answer written after the correction turn no longer makes the claim (`how: removed`), or a successful executor call backs it (`how: backed`).
- If the run ends with the claim still in the model's answer alongside other unfinished work, the event reads `shipped-partial`.

**2. Off switch for measurement only.** `withHarness({ disabledGuards: ["unverified_execution_claim"] })` turns this rule off and changes nothing else. A forked run can now isolate it with `fork-replay --toggle guard:unverified_execution_claim`. With the rule off:

- a claimed execution outcome is not an outstanding item;
- the terminal verifier does not reject it;
- no event is recorded;
- claimed completed actions ("I've sent the email") are still checked.

**3. The correction says what the run's executors can run.** The guidance is read from each executor tool's definition: its name, its parameters, the values its language parameter accepts, and any plain statement that it runs no shell commands. Tool names are never hardcoded.

- **No executor can run a command** (for example `code-execute`, which runs JavaScript, TypeScript or Python but no shell commands): the correction says plainly that no tool on this run can run the check, names each executor's limit, and asks the model to remove the claim and say it was not verified. Before, it asked the model to "run the check", and models spent a call sending `bun test` to a code runner that refused it.
- **An executor runs commands:** the correction names that executor as the way to run the check.
- **A definition says nothing either way:** the previous wording stays.
