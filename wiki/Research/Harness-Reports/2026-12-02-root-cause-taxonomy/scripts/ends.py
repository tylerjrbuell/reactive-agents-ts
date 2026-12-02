import json, sys, collections
rows = json.load(open(sys.argv[0].rsplit("/", 1)[0] + "/attr.json"))
c = collections.Counter()
graded_ok_but_failed = collections.Counter()
maxtok = collections.Counter()
maxtok_runs = collections.Counter()
for r in rows:
    ev = [json.loads(l) for l in open(r["path"])]
    end = [e for e in ev if e["kind"] in ("run-completed", "run-aborted")]
    by = end[-1].get("terminatedBy", end[-1]["kind"]) if end else "none"
    st = end[-1].get("status", "aborted") if end else "none"
    g = [e for e in ev if e["kind"] == "eval-graded"]
    sc = g[0]["score"] if g else None
    c[(r["tier"], by, "solved" if sc == 1 else "unsolved")] += 1
    if sc == 1 and st != "success":
        graded_ok_but_failed[(r["tier"], r["task"], by)] += 1
    n = 0
    for e in ev:
        if e["kind"] == "llm-exchange":
            resp = e.get("response") or {}
            if resp.get("stopReason") == "max_tokens":
                n += 1
    if n:
        maxtok[(r["tier"])] += n
        maxtok_runs[(r["tier"], "solved" if sc == 1 else "unsolved")] += 1
print("== terminatedBy x solved")
for k, v in sorted(c.items()):
    print(v, k)
print("== graded 1.0 but run status != success")
for k, v in sorted(graded_ok_but_failed.items()):
    print(v, k)
print("== max_tokens stops", dict(maxtok), dict(maxtok_runs))
