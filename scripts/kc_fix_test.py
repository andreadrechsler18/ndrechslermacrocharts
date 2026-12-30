"""Temporary: exercise the KC Fed path only (no other banks, no commits)."""
import json, os, sys, tempfile
sys.path.insert(0, os.path.dirname(__file__))
import fetch_fed_surveys as f

def load(n):
    with open(f"data/json/fed_surveys/fed_{n}.json") as fh:
        return {s["id"]: {p["date"]: p["value"] for p in s["data"] if p["value"] is not None}
                for s in json.load(fh)["series"] if s["name"].startswith("Kansas City")}

old = {n: load(n) for n in ("mfg", "svc")}
f.SOURCES = {k: v for k, v in f.SOURCES.items() if k.startswith("kc_")}
out, ok = [], True

def go(label):
    global new
    env = tempfile.mktemp(); open(env, "w").close(); os.environ["GITHUB_ENV"] = env
    for s in f.SOURCES.values(): s["url"] = None
    f.run()
    new = {n: load(n) for n in ("mfg", "svc")}
    flagged = "KC_STALE=true" in open(env).read()
    latest = {n: max(max(s) for s in new[n].values()) for n in new}
    out.append(f"{label}: latest={latest} flagged={flagged}")
    return flagged, latest

pages = {k: s["landing"] for k, s in f.SOURCES.items()}
for s in f.SOURCES.values(): s["landing"] = "https://www.kansascityfed.org/surveys/no-such-page/"
flagged, _ = go("broken discovery")
ok &= flagged
for k, s in f.SOURCES.items(): s["landing"] = pages[k]
flagged, latest = go("normal")
ok &= not flagged and all(v == "2026-12-01" for v in latest.values())
out.append("saved links=" + json.dumps(json.load(open(f.KC_URL_CACHE))))
for n in old:
    lost = set(old[n]) - set(new[n])
    gone = sum(d not in new[n].get(i, {}) for i, s in old[n].items() for d in s)
    chg = sorted({d for i, s in old[n].items() for d, v in s.items() if new[n].get(i, {}).get(d, v) != v})
    out.append(f"{n}: series {len(old[n])}->{len(new[n])}, lost series={sorted(lost)}, lost points={gone}, months revised={len(chg)} {chg[:1]}..{chg[-1:]}")
    ok &= not lost and not gone
print(f"::{'notice' if ok else 'error'} title=KC test {'PASS' if ok else 'FAIL'}::" + " | ".join(out))
sys.exit(not ok)
