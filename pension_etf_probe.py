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

import openpyxl
FILE = "https://file.koreainvestment.com/servlet/Download?file_path=customer/notice/&file_name=ETF_REITs_LIST_RP_260930.xlsx"
fr = s.get(FILE, headers=H, timeout=60)
print("FILE", fr.status_code, len(fr.content), fr.headers.get("content-type"))
wb = openpyxl.load_workbook(io.BytesIO(fr.content), read_only=True, data_only=True)
for ws in wb.worksheets:
    rows = list(ws.iter_rows(values_only=True))
    print("SHEET", ws.title, len(rows))
    for row in rows[:8]:
        print("ROW", [str(c)[:30] if c is not None else None for c in row])
    width = max((len(r) for r in rows), default=0)
    for ci in range(width):
        vals = [str(r[ci]).strip() for r in rows[5:] if ci < len(r) and r[ci] is not None]
        uniq = sorted(set(vals))
        if 0 < len(uniq) <= 12:
            print("COL", ci, uniq)
