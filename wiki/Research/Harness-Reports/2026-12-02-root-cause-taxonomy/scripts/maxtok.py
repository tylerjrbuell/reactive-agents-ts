import json, sys, collections
rows = json.load(open(sys.argv[0].rsplit("/", 1)[0] + "/attr.json"))
tier = sys.argv[1]
for r in rows:
    if r["tier"] != tier:
        continue
    ev = [json.loads(l) for l in open(r["path"])]
    hits = []
    for e in ev:
        if e["kind"] == "llm-exchange":
            resp = e.get("response") or {}
            if resp.get("stopReason") == "max_tokens":
                calls = [t.get("name") for t in resp.get("toolCalls") or []]
                hits.append(f"seq{e['seq']} it{e['iter']} {e.get('purpose')} maxTokens={e.get('maxTokens')} out={resp.get('tokensOut')} calls={calls} textlen={len(resp.get('content') or '')}")
    if hits:
        g = [e for e in ev if e["kind"] == "eval-graded"]
        print(r["task"], r["runId"], r["reason"], "score", g[0]["score"] if g else None)
        for h in hits:
            print("   ", h)
