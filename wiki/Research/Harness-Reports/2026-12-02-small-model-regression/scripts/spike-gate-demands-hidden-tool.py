"""Zero-token spike for design change D1 (2026-12-02 small-model report).

Over the Cortex event store (read-only), count runs whose exit gate refused or ended
the run while an `outstanding` item named an MCP tool (`server/tool`, in backticks)
that was not on that iteration's tool surface (`ToolSurfaceResolvedEmitted.visible`).

Usage: python3 spike-gate-demands-hidden-tool.py <cortex.db>
"""
import collections
import json
import re
import sqlite3
import sys

db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
model = dict(db.execute("select run_id, model from cortex_runs"))
runs = collections.defaultdict(lambda: {"vis": {}, "hits": 0, "gate": 0})
rows = db.execute(
    "select run_id, type, payload from cortex_events "
    "where type in ('ToolSurfaceResolvedEmitted','GuardFiredEmitted') order by run_id, seq"
)
for rid, typ, payload in rows:
    d = json.loads(payload)
    r = runs[rid]
    if typ == "ToolSurfaceResolvedEmitted":
        r["vis"][d.get("iteration")] = set(d.get("visible") or [])
    elif d.get("guard") == "exit_gate" and d.get("outcome") in ("block", "terminate"):
        r["gate"] += 1
        it = d.get("iteration")
        vis = r["vis"].get(it) or r["vis"].get((it or 1) - 1) or set()
        for item in (d.get("metadata") or {}).get("outstanding") or []:
            for tool in re.findall(r"`([^`]+)`", item):
                if "/" in tool and tool not in vis:
                    r["hits"] += 1
total, hit = collections.Counter(), collections.Counter()
for rid, r in runs.items():
    if r["gate"]:
        total[model.get(rid)] += 1
        if r["hits"]:
            hit[model.get(rid)] += 1
for m in total:
    print(f"{m}: {hit[m]}/{total[m]} gate-refusing runs demanded an MCP tool not on the wire")
