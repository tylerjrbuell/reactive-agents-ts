---
"reactive-agents": minor
---

The goal API is now exported from `reactive-agents`: `pursueGoal`, `evaluateGoal` and `goalRunOf`. Before, it was reachable only from `@reactive-agents/runtime`.

A goal pursues one objective across several runs. It works in segments: one segment is one ordinary run or chat turn that you supply through `runSegment`. After each segment the goal's criteria and budget are checked, and the pursuit ends as `achieved`, `stalled`, `blocked`, `budget-exhausted` or `cancelled`. Cancel and budget are checked between segments only. Nothing is scheduled or persisted for you, and there is no builder or session method yet.

New exported types: `PursueGoalOptions`, `PursueGoalResult`, `GoalSegmentResult`, `GoalEvaluation`, `GoalCheckOutcome`, `EvaluateGoalOptions`, `GoalRunOutcome`, `GoalRunResultSlice`, `GoalRunEventSlice`, and the goal state types `GoalState`, `GoalCriterion`, `GoalCriterionCheck`, `GoalBudget`, `GoalStatus`, `GoalVerdict`, `GoalSpent`.

Experimental: the shape may change in any release.
