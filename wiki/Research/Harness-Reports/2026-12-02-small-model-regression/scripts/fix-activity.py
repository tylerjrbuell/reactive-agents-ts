"""Per-cell mechanism activity for the "After fixes" section (2026-12-02 small-model report).

For each probe trace under <results-dir>/traces, count the guard events the fixes emit
(`owed-tool-pinned`, `open-work-advisory`, plus `plan-todo-churn`, `exit_gate` denials)
and read the run's ending. Prints one row per arm x model.

Usage: python3 fix-activity.py <results-dir>
"""
import collections
import glob
import json
import os
import sys

root = sys.argv[1]
cells = collections.defaultdict(lambda: {"runs": 0, "runs_owed": 0, "owed": 0, "runs_adv": 0, "adv": 0, "churn": 0, "gate_deny": 0, "max_in": [], "ends": []})
for d in sorted(glob.glob(os.path.join(root, "traces", "*"))):
    parts = os.path.basename(d).split("__")
    if len(parts) < 3:
        continue
    key = (parts[1], parts[2])
    files = [f for f in glob.glob(os.path.join(d, "*.jsonl")) if not f.endswith("llm-direct.jsonl")]
    if not files:
        continue
    c = cells[key]
    c["runs"] += 1
    owed = adv = 0
    max_in = 0
    end = "?"
    for line in open(files[0]):
        e = json.loads(line)
        k = e.get("kind")
        if k == "guard-fired":
            g, o = e.get("guard"), e.get("outcome")
            if g == "owed-tool-pinned":
                owed += 1
            elif g == "open-work-advisory":
                adv += 1
            elif g == "plan-todo-churn":
                c["churn"] += 1
            elif g == "exit_gate" and o in ("block", "terminate"):
                c["gate_deny"] += 1
        elif k == "llm-exchange":
            max_in = max(max_in, (e.get("response") or {}).get("tokensIn") or 0)
        elif k == "run-completed":
            end = f"{e.get('status')}/{e.get('terminatedBy')}"
    c["owed"] += owed
    c["adv"] += adv
    c["runs_owed"] += 1 if owed else 0
    c["runs_adv"] += 1 if adv else 0
    c["max_in"].append(max_in)
    c["ends"].append(end)
print("arm | model | runs | runs with owed-tool-pinned (events) | runs with open-work-advisory (events) | plan-todo-churn | exit-gate denials | max input tokens (median) | endings")
for (arm, model), c in sorted(cells.items()):
    mi = sorted(c["max_in"])[len(c["max_in"]) // 2] if c["max_in"] else 0
    ends = collections.Counter(c["ends"])
    print(f"{arm} | {model} | {c['runs']} | {c['runs_owed']} ({c['owed']}) | {c['runs_adv']} ({c['adv']}) | {c['churn']} | {c['gate_deny']} | {mi} | {dict(ends)}")
