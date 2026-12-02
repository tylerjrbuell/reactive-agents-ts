import json, sys, collections
rows = json.load(open(sys.argv[1]))
n = collections.Counter(); s = collections.Counter()
for r in rows:
    ev = [json.loads(l) for l in open(r["path"])]
    g = [e for e in ev if e["kind"] == "eval-graded"]
    n[(r["tier"], r["task"])] += 1
    if g and g[0]["score"] == 1: s[(r["tier"], r["task"])] += 1
tiers = sorted({k[0] for k in n}); tasks = sorted({k[1] for k in n})
print("task".ljust(20), *[t.ljust(14) for t in tiers])
for t in tasks:
    print(t.ljust(20), *[f"{s[(ti,t)]}/{n[(ti,t)]}".ljust(14) for ti in tiers])
print("TOTAL".ljust(20), *[f"{sum(s[(ti,t)] for t in tasks)}/{sum(n[(ti,t)] for t in tasks)}".ljust(14) for ti in tiers])
