import json, sys, collections, re
# rw-7: per edit target, is the model's LAST write identical to the file it read, modulo comments/whitespace?
rows = json.load(open(sys.argv[0].rsplit("/", 1)[0] + "/attr.json"))

def strip(s):
    s = re.sub(r"//[^\n]*", "", s)
    s = re.sub(r"/\*.*?\*/", "", s, flags=re.S)
    return re.sub(r"\s+", "", s)

c = collections.Counter()
per_run = collections.Counter()
for r in rows:
    if r["task"] != "rw-7":
        continue
    ev = [json.loads(l) for l in open(r["path"])]
    original = {}
    last_write = {}
    for e in ev:
        if e["kind"] == "tool-call-end" and e.get("ok") and e.get("toolName") == "file-read":
            p = str((e.get("args") or {}).get("path", "")).rsplit("/", 1)[-1]
            if p.endswith(".ts") and p not in original:
                original[p] = e.get("result", "")
        if e["kind"] == "tool-call-start" and e.get("toolName") == "file-write":
            p = str((e.get("args") or {}).get("path", "")).rsplit("/", 1)[-1]
            last_write[p] = (e.get("args") or {}).get("content", "")
    g = [e for e in ev if e["kind"] == "eval-graded"]
    solved = bool(g and g[0].get("score") == 1)
    noops = [p for p, w in last_write.items() if p in original and strip(w) == strip(original[p])]
    for p in ("validator.ts", "processor.ts", "pipeline.ts"):
        if p in last_write and p in original:
            c[(r["tier"], p, "noop" if p in noops else "changed")] += 1
        elif p in original:
            c[(r["tier"], p, "read-not-written")] += 1
    per_run[(r["tier"], "any-noop" if noops else "none", "solved" if solved else "fail")] += 1
for k, v in sorted(c.items()):
    print(k, v)
for k, v in sorted(per_run.items()):
    print(k, v)
