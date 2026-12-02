import json, sys, collections, re
rows = json.load(open(sys.argv[0].rsplit("/", 1)[0] + "/attr.json"))
NOTES = [17, 42, 8, 63, 29, 54]
c = collections.Counter()
runs_with_misbind = collections.Counter()
runs_with_unread = collections.Counter()
tot = collections.Counter()
for r in rows:
    if r["task"] != "h3-todo-heavy":
        continue
    tot[r["tier"]] += 1
    ev = [json.loads(l) for l in open(r["path"])]
    read = set()
    mis = unread = False
    for e in ev:
        if e["kind"] == "tool-call-end" and e.get("ok") and e.get("toolName") == "file-read":
            m = re.search(r"notes-(\d)", json.dumps(e.get("args")))
            if m:
                read.add(int(m.group(1)))
        if e["kind"] == "tool-call-start" and e.get("toolName") == "file-write":
            a = e.get("args") or {}
            m = re.search(r"out-(\d)", str(a.get("path", "")))
            if not m:
                continue
            n = int(m.group(1))
            content = str(a.get("content", "")).strip()
            if content == str(NOTES[n - 1] * 2):
                k = "correct"
            elif content in [str(x * 2) for x in NOTES]:
                k = "misbound(other item's value)"
                mis = True
            elif not content.isdigit():
                k = "non-numeric(placeholder)"
            else:
                k = "wrong-number"
            if n not in read:
                k += "+input-unread"
                unread = True
            c[(r["tier"], k)] += 1
    if mis:
        runs_with_misbind[r["tier"]] += 1
    if unread:
        runs_with_unread[r["tier"]] += 1
for k, v in sorted(c.items()):
    print(k, v)
print("runs with misbinding", dict(runs_with_misbind), "runs writing unread", dict(runs_with_unread), "total", dict(tot))
