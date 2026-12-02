"""Zero-token spike for design change D5 (2026-12-02 small-model report).

For Cortex runs ended by `dispatcher-early-stop` or `stall_deliverable`, compare the
last two failed tool calls that executed: did the arguments or the error change?

Usage: python3 spike-early-stop-arg-change.py <cortex.db>
"""
import json
import sqlite3
import sys

db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
ended = [
    r[0]
    for r in db.execute(
        "select distinct run_id from cortex_events where type='AgentCompleted' "
        "and json_extract(payload,'$.terminationReason') in ('dispatcher-early-stop','stall_deliverable')"
    )
]
for rid in ended:
    calls = [
        json.loads(p)
        for (p,) in db.execute(
            "select payload from cortex_events where run_id=? and type='ToolCallCompleted' "
            "and json_extract(payload,'$.success')=0 order by seq",
            (rid,),
        )
    ]
    model = db.execute("select model from cortex_runs where run_id=?", (rid,)).fetchone()[0]
    term = db.execute(
        "select json_extract(payload,'$.terminationReason'), json_extract(payload,'$.totalIterations') "
        "from cortex_events where run_id=? and type='AgentCompleted'",
        (rid,),
    ).fetchone()
    if len(calls) < 2:
        print(model, rid, term, "failed calls", len(calls))
        continue
    a, b = calls[-2], calls[-1]
    same_args = json.dumps(a.get("args"), sort_keys=True) == json.dumps(b.get("args"), sort_keys=True)
    same_err = str(a.get("result") or a.get("error"))[:140] == str(b.get("result") or b.get("error"))[:140]
    print(model, rid, term, "failed calls", len(calls), "last2 sameArgs", same_args, "sameErrorHead", same_err)
