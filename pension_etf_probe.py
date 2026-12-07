"""Read-only probe of the official KIS retirement-pension ETF list attachment."""
import io, re, sys
import requests

PATH = "/pension/nwEtcinfo/Notice.jsp?cmd=A_NW_33030View&num=47729&subFlag=1"
HOSTS = ["eng.truefriend.com", "www.truefriend.com", "truefriend.com", "securities.koreainvestment.com", "eng.koreainvestment.com"]
H = {"User-Agent": "Mozilla/5.0"}
s = requests.Session()
r = None
for host in HOSTS:
    try:
        r = s.get("https://" + host + PATH, headers=H, timeout=30)
        print("HOST_OK", host, r.status_code, len(r.content))
        if r.ok and len(r.content) > 2000:
            break
    except Exception as exc:
        print("HOST_FAIL", host, type(exc).__name__, str(exc)[:120])
if r is None:
    sys.exit(1)
print("PAGE", r.status_code, len(r.content), r.encoding)
html = r.content.decode(r.apparent_encoding or "utf-8", errors="replace")
for m in re.finditer(r'(?i)(href|onclick|src)="([^"]*(?:download|xlsx|attach|file)[^"]*)"', html):
    print("LINK", m.group(2)[:200])
for m in re.finditer(r'(?i)[^"\s<>]*\.xlsx[^"\s<>]*', html):
    print("XLSX", m.group(0)[:200])
print("TEXT", re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html))[:600])

import openpyxl, collections
FILE = "https://file.koreainvestment.com/servlet/Download?file_path=customer/notice/&file_name=ETF_REITs_LIST_RP_260930.xlsx"
fr = s.get(FILE, headers=H, timeout=60)
wb = openpyxl.load_workbook(io.BytesIO(fr.content), read_only=True, data_only=True)
rows = list(wb["ETF"].iter_rows(values_only=True))[4:]
cur = [None, None, None]
data = []
extra = collections.Counter()
for r in rows:
    r = list(r) + [None] * 20
    if r[4] is None:
        continue
    for i in range(3):
        if r[i] not in (None, ""):
            cur[i:] = [r[i]] + [None] * (2 - i) if i < 2 else [r[i]]
    data.append((cur[0], cur[1], cur[2], r[3], str(r[4]).strip(), r[5], r[6], r[7]))
    for ci in range(12, 18):
        if r[ci] is not None: extra[ci] += 1
print("N", len(data), "extra", dict(extra))
print("CODEFMT", collections.Counter(("6digit" if len(d[4]) == 6 and d[4].isalnum() else d[4]) for d in data).most_common(5))
print("DUP", [c for c, n in collections.Counter(d[4] for d in data).items() if n > 1][:10])
print("LIMIT", collections.Counter(d[6] for d in data))
for k, n in sorted(collections.Counter((d[0], d[1], d[2]) for d in data).items(), key=lambda x: str(x[0])):
    print("CAT", k, n)
print("NAMES_SAMPLE", [d[3] for d in data[::40]])
