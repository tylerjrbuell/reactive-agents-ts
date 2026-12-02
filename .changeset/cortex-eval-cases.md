---
"@reactive-agents/cortex": minor
---

Cortex can pin a finished run as a saved eval case, and run it again after every change. In the run view, open **More actions** and choose **Save as eval case**, or use **Save as eval case** under a chat reply. The case keeps the task and the run's config (with every credential removed, so no key or URL secret is ever stored) and the expectations you write: the answer includes or excludes some text, equals an exact answer or matches a pattern, a tool is or is not called, the run stays within an iteration or cost limit, or a reader finds that a criterion is met.

The new **Evals** page groups cases into sets. **Run set** runs every case as a new run and grades it: each expectation shows its own pass or fail, with the model, iterations and cost, and a link to the run it produced and a compare with the run the case came from. **Run with changes** reruns a case or a set on a different provider, model, strategy or iteration cap, so a model swap shows which expectations still hold. Each case keeps its history and flags a regression, and each set shows its pass rate over time. A run that cannot be graded (it failed, was stopped, or waits on an approval) is recorded as not graded, never as a pass. **Export suite** writes the set as a framework `EvalSuite` for scripts and CI, and lists any check that format cannot express.

New API: `/api/evals` (sets, cases, draft, run, batches, export). The database gains three tables (`cortex_eval_sets`, `cortex_eval_cases`, `cortex_eval_results`); an existing database upgrades in place.
