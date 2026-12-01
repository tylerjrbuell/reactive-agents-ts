---
"@reactive-agents/reasoning": minor
"@reactive-agents/reactive-intelligence": minor
---

The kernel now decides "only the answer is left" from one open-work predicate (`kernel/loop/open-work.ts`). Before, the exit gate withheld tools for an answer turn whenever the compiled contract had no blocking item. In most runs the contract holds only the floor "answer" requirement, so tools were withheld while work was still open. A tool call on that turn failed the run 20 of 21 times in the 2026-12-01 forced-finish census.

The exit gate's answer turn, the budget answer turn and the lean final turn now read the same predicate. Open work is any of:

- a contract item;
- an open todo row (after the harness closes the rows its evidence settles);
- a requested change that no tool has made yet (core's `requestedChange` with the run's mutating tools, plus a task sentence naming a tool);
- an owed action call that failed and never succeeded later;
- an owed action call that an answer turn made and the harness refused.

While any of these is open, a guard stop is denied with the tools kept, and the gate's guidance names the open items. A refused or failed owed call is evidence, so it blocks success: the run ends partial (the model's draft plus an `Unfinished:` list) or failed, naming the call. A call is owed when the turn asks for a change, or when it is a declared write the run already made earlier in the same series. "Find the release date" owes no write. Todo rows and prose-inferred requests only advise. They keep the tools and are named to the model, but they never deny the model's own answer.

When an answer turn is spent on a tool call that was not owed work (for example a read), the gate re-asks once with a "reply in plain text" instruction instead of handing the run off unanswered. A second slip falls back to the existing decision. The refused call is recorded on the refusal step (`metadata.refusedCalls`).

The reactive-intelligence tool-failure redirect no longer tells the model to "try a different approach or tool" when the failures rejected the call's arguments. The kernel classifies the error (`isArgumentValidationError`) and passes `failingArgumentsRejected`. The redirect then asks for corrected arguments on the same tool, matching the kernel's own recovery hint. Other failures keep the alternate-tool redirect.
