import json, sys, collections
# Rounds (one model response) that both READ a not-yet-read file and WRITE a file:
# the write content was composed before the read result existed.
rows = json.load(open(sys.argv[0].rsplit("/", 1)[0] + "/attr.json"))
c = collections.Counter()
runs = collections.defaultdict(list)
guard = collections.Counter()
for r in rows:
    ev = [json.loads(l) for l in open(r["path"])]
    read = set()
    hit = False
    for e in ev:
        if e["kind"] == "guard-fired" and e.get("guard") == "write_before_read_guard":
            guard[r["tier"]] += 1
        if e["kind"] == "tool-call-end" and e.get("ok") and e.get("toolName") == "file-read":
            read.add(str((e.get("args") or {}).get("path", "")).rsplit("/", 1)[-1])
        if e["kind"] == "llm-exchange":
            calls = (e.get("response") or {}).get("toolCalls") or []
            reads = {str((t.get("arguments") or {}).get("path", "")).rsplit("/", 1)[-1] for t in calls if t.get("name") == "file-read"}
            writes = [t for t in calls if t.get("name") == "file-write"]
            if writes and (reads - read):
                hit = True
    g = [e for e in ev if e["kind"] == "eval-graded"]
    sc = g[0]["score"] if g else None
    if hit:
        c[(r["tier"], r["task"], "solved" if sc == 1 else "unsolved")] += 1
        runs[(r["tier"], r["task"])].append(r["runId"])
for k, v in sorted(c.items()):
    print(v, k)
print("write_before_read_guard fires:", dict(guard))
