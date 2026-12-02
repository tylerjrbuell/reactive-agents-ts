import json, sys
# For each request where an earlier result of the latest batch was truncated, print what took the "latest" slot.
rows = json.load(open(sys.argv[0].rsplit("/", 1)[0] + "/attr.json"))
for r in rows:
    if r["task"] != "rw-2":
        continue
    for l in open(r["path"]):
        e = json.loads(l)
        if e["kind"] != "llm-exchange":
            continue
        msgs = e.get("messages") or []
        last_a = max((i for i, m in enumerate(msgs) if m.get("role") == "assistant"), default=-1)
        tail = [m for m in msgs[last_a + 1:] if m.get("role") == "tool"]
        if len(tail) >= 2 and any("[content truncated" in str(m.get("content")) for m in tail[:-1]):
            print(r["tier"], r["runId"], "seq", e["seq"], "latest-slot:", str(tail[-1].get("content"))[:90].split("/")[0])
            break
