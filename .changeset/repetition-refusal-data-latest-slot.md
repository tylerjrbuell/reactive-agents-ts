---
"@reactive-agents/reasoning": patch
---

A `repetition_guard` refusal now says what was repeated. A call with a target (a file path, URL, id or command) names that target, how many of the tool's calls hit it, and the step where these exact arguments already ran, and says a call on a target the tool has not used yet still runs. Before, six writes to six files and then a rewrite of the first read "You have already called file-write 6 times. Stop repeating this tool." A call with no target keeps the old wording. The leading "You have already called X N times." sentence is unchanged. The refusal's `guard-fired` event now carries the count rule's inputs in its metadata: `priorCalls`, `threshold`, `backstop`, `noNewInformation`, and `target`, `targetCalls`, `identicalStep` when they apply.

The newest executed tool result keeps the full latest-result budget when an earlier result had no stored value. The slot was matched by a count of rendered results, which skipped that result and handed the slot to the next event, such as a refused call that carries no data.
