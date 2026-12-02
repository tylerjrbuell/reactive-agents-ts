"""Zero-token spike: would a deterministic heal make cogito's failed code-execute calls run?
Heals tried, in order: (1) label-less code that is Python -> run as Python; (2) uniform extra
indent on lines 2..n -> dedent those lines; (3) pandas import -> no heal (report only).
Runs each payload with the host python3 in a scratch dir holding the task's CSV fixture."""
import json, sys, os, re, subprocess, tempfile, shutil

rows = json.load(open(sys.argv[1]))
fixtures = sys.argv[2]

def heal(code):
    lines = code.split("\n")
    # code lines after the first (comments carry no indentation meaning in Python)
    rest = [l for l in lines[1:] if l.strip() and not l.lstrip().startswith("#")]
    if rest and all(l.startswith(" ") for l in rest) and min(len(l) - len(l.lstrip(" ")) for l in rest) == 1:
        lines = [lines[0]] + [l[1:] if l.startswith(" ") else l for l in lines[1:]]
    return "\n".join(lines)

for r in rows:
    if r["tier"] != "cogito_8b" or r["task"] not in ("h3-required-tools",):
        continue
    for l in open(r["path"]):
        e = json.loads(l)
        if e["kind"] == "tool-call-end" and e.get("toolName") == "code-execute" and not e.get("ok"):
            code = (e.get("args") or {}).get("code", "")
            lang = (e.get("args") or {}).get("language")
            looks_py = bool(re.search(r"^\s*(import \w+|from \w+ import|def |print\()", code, re.M))
            healed = heal(code)
            d = tempfile.mkdtemp()
            shutil.copy(os.path.join(fixtures, "h3-required-tools__readings.csv"), os.path.join(d, "readings.csv"))
            p = subprocess.run(["python3", "-I", "-c", healed], cwd=d, capture_output=True, text=True, timeout=20)
            mean = open(os.path.join(d, "mean.txt")).read().strip() if os.path.exists(os.path.join(d, "mean.txt")) else None
            err = (p.stderr.strip().splitlines() or [""])[-1]
            print(r["runId"], f"label={lang} looksPython={looks_py} rc={p.returncode} mean.txt={mean} out={p.stdout.strip()[:30]!r} err={err[:70]!r}")
            shutil.rmtree(d)
