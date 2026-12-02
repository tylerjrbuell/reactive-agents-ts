import json, sys, collections
# Runs where a tool result from the LATEST assistant batch was rendered truncated
# (demoted to "older" because a later sibling result, e.g. a guard refusal or another
# parallel read, took the "latest" slot).
rows = json.load(open(sys.argv[0].rsplit("/", 1)[0] + "/attr.json"))
stat = collections.Counter()
fail = collections.Counter()
examples = collections.defaultdict(list)
for r in rows:
    ev = [json.loads(l) for l in open(r["path"])]
    hit = False
    first_seq = None
    for e in ev:
        if e["kind"] != "llm-exchange":
            continue
        msgs = e.get("messages") or []
        # last assistant index
        last_a = max((i for i, m in enumerate(msgs) if m.get("role") == "assistant"), default=-1)
        if last_a < 0:
            continue
        tail = [m for m in msgs[last_a + 1:] if m.get("role") == "tool"]
        if len(tail) < 2:
            continue
        for m in tail[:-1]:
            c = m.get("content")
            c = c if isinstance(c, str) else json.dumps(c)
            if "[content truncated" in c:
                hit = True
                first_seq = first_seq or e["seq"]
    key = (r["tier"], r["task"])
    stat[key] += 1 if hit else 0
    if hit and r["reason"] != "not-failed":
        fail[key] += 1
    if hit:
        examples[key].append(f"{r['runId']}@{first_seq}:{r['reason']}")
tot = collections.Counter((r["tier"], r["task"]) for r in rows)
for k in sorted(tot):
    if stat[k]:
        print(k, f"demoted-in-latest-batch runs={stat[k]}/{tot[k]} of-which-failed={fail[k]}", examples[k][:3])
