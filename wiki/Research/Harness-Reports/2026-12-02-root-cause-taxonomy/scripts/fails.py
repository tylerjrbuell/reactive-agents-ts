import json, sys, collections
rows = json.load(open(sys.argv[0].rsplit("/", 1)[0] + "/attr.json"))
task = sys.argv[1]
c = collections.Counter()
for r in rows:
    if r["task"] != task:
        continue
    ev = [json.loads(l) for l in open(r["path"])]
    g = [e for e in ev if e["kind"] == "eval-graded"]
    if not g:
        c[(r["tier"], "no-grade")] += 1
        continue
    fails = tuple(sorted(ch["name"][:50] for ch in g[0].get("checks", []) if not ch.get("passed")))
    end = [e for e in ev if e["kind"] == "run-completed"]
    by = end[-1].get("terminatedBy") if end else "aborted"
    c[(r["tier"], fails, by)] += 1
for k, v in sorted(c.items(), key=lambda x: (x[0][0], -x[1])):
    print(v, k)
