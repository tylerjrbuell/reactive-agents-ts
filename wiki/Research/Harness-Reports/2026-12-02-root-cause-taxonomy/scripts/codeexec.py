import json, sys, collections, re
rows = json.load(open(sys.argv[0].rsplit("/", 1)[0] + "/attr.json"))
cls = collections.Counter()
runs = collections.defaultdict(set)
retry_after_err = collections.Counter()
for r in rows:
    ev = [json.loads(l) for l in open(r["path"])]
    ce = [e for e in ev if e["kind"] == "tool-call-end" and e.get("toolName") == "code-execute"]
    first_err_idx = None
    for i, e in enumerate(ce):
        if e.get("ok"):
            c = "ok"
        else:
            err = e.get("error", "")
            code = (e.get("args") or {}).get("code", "")
            if "shell command" in err:
                c = "shell-input"
            elif "IndentationError" in err:
                c = "py-indent"
            elif "No module named" in err:
                m = re.search(r"No module named '(\w+)'", err)
                c = "py-missing-module:" + (m.group(1) if m else "?")
            elif "not valid JavaScript" in err and re.search(r"^\s*(import \w+( as \w+)?|from \w+ import|def |print\()", code, re.M):
                c = "python-sent-as-js"
            elif "not valid JavaScript" in err:
                c = "js-syntax"
            elif "not valid Python" in err:
                c = "py-syntax"
            else:
                c = "other:" + err[:60].split("\n")[0]
        cls[(r["tier"], c)] += 1
        runs[(r["tier"], c)].add(r["runId"])
    errs = [i for i, e in enumerate(ce) if not e.get("ok")]
    if errs:
        later = len(ce) - 1 > errs[0]
        retry_after_err[(r["tier"], "retried" if later else "no-retry")] += 1
for k, v in sorted(cls.items()):
    print(k, v, "runs", len(runs[k]))
print(dict(retry_after_err))
