"""Audit resource-meter ablation reports against their traces (joined by traceId).

usage: python3 -I audit.py <trace-dir>[,<trace-dir>...] <report.json> [...]
Prints per-run rows and per (model, variant) summaries: accuracy, terminatedBy,
timeouts, R1 activation (Meter line + config flag), billed/cache tokens, USD.
"""
import json, os, sys
from collections import defaultdict

trace_dirs = sys.argv[1].split(",")
reports = sys.argv[2:]

def find_trace(tid):
    for d in trace_dirs:
        p = os.path.join(d, tid + ".jsonl")
        if os.path.exists(p):
            return p
    return None

def read_trace(p):
    out = {"meter_lines": 0, "cfg_meter": None, "terminatedBy": None, "status": None,
           "iters": 0, "usd": 0.0, "usd_final": None, "cost_complete": None,
           "tin": 0, "tout": 0, "cache_read": 0, "cache_write": 0, "calls": 0, "cache_hit_calls": 0}
    raw = open(p, encoding="utf-8").read()
    out["meter_lines"] = raw.count("Meter: ")
    for line in raw.splitlines():
        r = json.loads(line)
        k = r.get("kind")
        if k == "run-started" and r.get("depth", 0) == 0:
            s = json.dumps(r.get("config", {}))
            i = s.find('"resourceMeter": ')
            out["cfg_meter"] = s[i + 17:i + 22].startswith("true") if i >= 0 else None
        elif k == "run-completed" and r.get("depth", 0) == 0:
            out["terminatedBy"] = r.get("terminatedBy"); out["status"] = r.get("status")
        elif k == "iteration-exit":
            out["iters"] = max(out["iters"], r.get("iter", 0) + 1)
            out["cap"] = r.get("maxIterations")
        elif k == "llm-exchange":
            resp = r.get("response") or {}
            out["calls"] += 1
            msgs = r.get("messages") or []
            shown = any("Meter: " in str(m.get("content")) for m in msgs)
            hidden = (not shown) and any(len(str(m.get("content"))) >= 2000 for m in msgs)
            out["calls_meter_shown"] = out.get("calls_meter_shown", 0) + (1 if shown else 0)
            out["calls_meter_hidden"] = out.get("calls_meter_hidden", 0) + (1 if hidden else 0)
            sf = [x for x in (r.get("context") or {}).get("sections", []) if x.get("section") == "standing-frame"]
            if "sf0" not in out and sf: out["sf0"] = sf[0].get("chars")
            out["usd"] += resp.get("costUsd") or 0
            out["tin"] += resp.get("tokensIn") or 0
            out["tout"] += resp.get("tokensOut") or 0
            cr = resp.get("cacheReadTokensIn") or 0
            cw = resp.get("cacheCreationTokensIn") or 0
            out["cache_read"] += cr; out["cache_write"] += cw
            if cr > 0: out["cache_hit_calls"] += 1
        elif k == "run-cost-finalized":
            out["usd_final"] = r.get("totalCostUsd"); out["cost_complete"] = r.get("costComplete")
    return out

agg = defaultdict(lambda: defaultdict(float))
rows = []
for rp in reports:
    rep = json.load(open(rp))
    for tr in rep.get("taskReports", []):
        for run in tr.get("runs", []):
            acc = next((d for d in run["dimensions"] if d["dimension"] == "accuracy"), {})
            inconcl = acc.get("scoreState") == "inconclusive"
            tid = run.get("traceId")
            tp = find_trace(tid) if tid else None
            t = read_trace(tp) if tp else None
            arm = tr["variantId"]
            r1_ok = None
            if t:
                want = arm == "ra-meter-on"
                if want:
                    # every think call shows the line, or its message text is cut at the
                    # trace's 2000-char limit (tail hidden; standing-frame size checked apart)
                    covered = t.get("calls_meter_shown", 0) + t.get("calls_meter_hidden", 0)
                    r1_ok = t["cfg_meter"] is True and t["calls"] > 0 and covered >= t["calls"] and t["meter_lines"] + t.get("calls_meter_hidden", 0) > 0
                else:
                    r1_ok = t["meter_lines"] == 0 and t["cfg_meter"] is False
            hitcap = bool(t and t.get("cap") and t["iters"] >= t["cap"])
            row = dict(model=tr["modelVariantId"], task=tr["taskId"], arm=arm, i=run["runIndex"],
                       acc=acc.get("score"), inconcl=acc.get("inconclusiveReason") if inconcl else "",
                       dur=round(run.get("durationMs", 0) / 1000), billed=run.get("billedTokens"),
                       cacheR=run.get("cacheReadTokens"), status=run.get("status"), end=run.get("endStatus"),
                       term=t and t["terminatedBy"], iters=t and t["iters"], meter=t and t["meter_lines"],
                       r1=r1_ok, usd=t and round(t["usd"], 5), usd_final=t and t["usd_final"],
                       costComplete=t and t["cost_complete"], calls=t and t["calls"],
                       cacheHitCalls=t and t["cache_hit_calls"], trace=bool(tp), hitcap=hitcap,
                       meterHidden=t and t.get("calls_meter_hidden", 0), sf0=t and t.get("sf0"))
            rows.append(row)
            a = agg[(row["model"], arm)]
            a["runs"] += 1
            a["timeouts"] += 1 if row["inconcl"] == "execution-timeout" else 0
            a["inconclusive"] += 1 if inconcl else 0
            if not inconcl:
                a["measured"] += 1; a["acc_sum"] += acc.get("score") or 0
            a["max_iter"] += 1 if row["term"] == "max_iterations" else 0
            a["hit7"] += 1 if hitcap else 0
            a["r1_bad"] += 1 if r1_ok is False else 0
            a["no_trace"] += 0 if tp else 1
            a["billed"] += row["billed"] or 0
            a["cacheR"] += row["cacheR"] or 0
            a["usd"] += (t["usd"] if t else 0)
            a["dur"] += row["dur"]

for r in rows:
    print(json.dumps(r))
print()
print("model | arm | runs | measured | meanAcc | timeouts | inconcl | max_iter | usedBudget | R1bad | noTrace | billed | cacheRead | usd | meanDur")
for (m, arm), a in sorted(agg.items()):
    mean = a["acc_sum"] / a["measured"] if a["measured"] else float("nan")
    print(f'{m} | {arm} | {int(a["runs"])} | {int(a["measured"])} | {mean:.3f} | {int(a["timeouts"])} | {int(a["inconclusive"])} | '
          f'{int(a["max_iter"])} | {int(a["hit7"])} | {int(a["r1_bad"])} | {int(a["no_trace"])} | {int(a["billed"])} | {int(a["cacheR"])} | '
          f'{a["usd"]:.4f} | {a["dur"] / a["runs"]:.0f}s')
