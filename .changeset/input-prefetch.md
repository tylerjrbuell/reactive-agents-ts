---
"@reactive-agents/reasoning": minor
---

New opt-in harness option `inputPrefetch` (`.withHarness({ inputPrefetch: true })` or `RA_INPUT_PREFETCH=1`; default off until the adaptive default-on gate measures it).

Before the first model call of a run, the harness reads the input files the task names, as if the model had called `file-read` for each. The model then starts with the file contents it would otherwise spend its first iteration reading. On recorded local runs that first iteration was only such a read in 43-56% of qwen3 and gemma runs.

A file is read only when all of these hold:

- the task names it as an input, not as a file the task writes;
- no negation or exclusion word comes before it in the same clause ("do not open", "ignore", "without", "except", "don't touch", ...). When in doubt the file is not read;
- it exists inside the run's file roots, including `additionalRoots`, and is not a credential path;
- the run's own `file-read` is on its tool list, allowed by the tool policy and the act-time guards, and needs no approval;
- it fits a size budget scaled to the context window: one file at most 10% of the window, all files together at most 25%, at most 4 files.

The reads run through the normal tool execution path, so tool policy, approval preflight, result storage and traces apply. The model sees them as ordinary tool calls and results, with no extra guidance text. Each observation carries an `input-prefetch` intervention record, which also appears in `receipt.interventions`. One `guard-fired` event (`guard: "input-prefetch"`) lists the files read and the files skipped, with the reason for each. A task that names no qualifying file gets exactly the requests it got with the option off.
