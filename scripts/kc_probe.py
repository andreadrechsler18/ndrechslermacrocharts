"""Temporary: compare how KC Fed responds to different client identities."""
import time
import requests

B = "https://www.kansascityfed.org"
FAKE = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
PLAIN = requests.utils.default_user_agent()
PAGES = {
    "mfg page": "/surveys/manufacturing-survey/",
    "svc page": "/surveys/services-survey/",
    "oct file": "/documents/20083/Copy_of_2026Oct22historicalmfg.xlsx",
}
out = []
for rnd in (1, 2):
    for pname, path in PAGES.items():
        for uname, ua in (("browser-UA", FAKE), ("plain-UA", PLAIN)):
            s = time.time()
            try:
                r = requests.get(B + path, headers={"User-Agent": ua}, timeout=15)
                res = f"{r.status_code} {len(r.content)}b"
            except requests.RequestException as e:
                res = type(e).__name__
            out.append(f"r{rnd} {pname} {uname}: {res} {time.time() - s:.1f}s")
print("::notice title=probe::" + " | ".join(out))
