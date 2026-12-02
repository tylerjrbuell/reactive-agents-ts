"""Zero-token spike: a task-blind tabular profile of a CSV tool result.
Rules are format-generic (no task knowledge): numeric columns get count/sum/mean/min/max;
low-cardinality text columns (2..12 distinct values, not unique ids) get per-value counts and
per-value sum/mean of every numeric column; every pair of low-cardinality columns gets counts."""
import json, sys, csv, io, itertools

def is_num(s):
    try:
        float(s)
        return True
    except ValueError:
        return False

def profile(text):
    rows = list(csv.DictReader(io.StringIO(text)))
    if not rows:
        return ""
    cols = list(rows[0].keys())
    num = [c for c in cols if all(is_num(r[c]) for r in rows)]
    cat = [c for c in cols if c not in num and 2 <= len({r[c] for r in rows}) <= 12]
    out = [f"rows={len(rows)}"]
    for c in num:
        xs = [float(r[c]) for r in rows]
        out.append(f"{c}: sum={round(sum(xs), 2)} mean={round(sum(xs) / len(xs), 2)} min={min(xs)} max={max(xs)}")
    for g in cat:
        for v in sorted({r[g] for r in rows}):
            sub = [r for r in rows if r[g] == v]
            parts = [f"n={len(sub)}"] + [f"{c}.sum={round(sum(float(r[c]) for r in sub), 2)} {c}.mean={round(sum(float(r[c]) for r in sub) / len(sub), 2)}" for c in num]
            out.append(f"{g}={v}: " + " ".join(parts))
    for a, b in itertools.combinations(cat, 2):
        for va in sorted({r[a] for r in rows}):
            cells = []
            for vb in sorted({r[b] for r in rows}):
                n = sum(1 for r in rows if r[a] == va and r[b] == vb)
                if n:
                    cells.append(f"{vb}:{n}")
            out.append(f"{a}={va} by {b}: " + ", ".join(cells))
    return "\n".join(out)

if __name__ == "__main__":
    # argv: <fixture.csv>  or  <trace path> <file name to pull from the first ok file-read>
    if sys.argv[1].endswith(".csv"):
        text = open(sys.argv[1]).read()
        p = profile(text)
        print(f"[{sys.argv[1]}] input {len(text)} chars -> profile {len(p)} chars")
        print(p)
        sys.exit(0)
    path, name = sys.argv[1], sys.argv[2]
    for l in open(path):
        e = json.loads(l)
        if e["kind"] == "tool-call-end" and e.get("ok") and e.get("toolName") == "file-read" and name in json.dumps(e.get("args")):
            res = e.get("result", "")
            if res.startswith("{"):
                res = json.loads(res).get("content", res)
            if "compressed preview" in res:
                continue
            p = profile(res)
            print(f"[{name}] input {len(res)} chars -> profile {len(p)} chars")
            print(p)
            break
