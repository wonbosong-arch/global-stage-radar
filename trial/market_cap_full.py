"""Read-only full-universe KIS market-cap trial (price-detail, one symbol per call).
Usage: market_cap_full.py PART   (US1|US2|US3|ASIA). Logs compact rows only; saves nothing."""
import sys, time, json, io
from datetime import date
import pandas as pd, requests
from kis_provider import KISOverseasPrices, request_with_token_recovery

PART = sys.argv[1]
PATH = "/uapi/overseas-price/v1/quotations/price-detail"

class MemStore:
    def __init__(self): self.saved = {}
    def get(self, key, missing_ok=False, **k): return None, None
    def put(self, key, payload, previous=None): self.saved[key] = payload

def us_symbols():
    c = pd.read_csv("data/stock_universe_candidates.csv", dtype=str).fillna("")
    c = c[c.exchange.isin(["NAS", "NYS", "AMS"])][["exchange", "symbol"]]
    u = pd.read_csv("data/unranked_us_stock_master.csv", dtype=str).fillna("")
    u = u.rename(columns={"listing_exchange": "exchange"})[["exchange", "symbol"]]
    allx = pd.concat([c, u]).drop_duplicates().sort_values(["exchange", "symbol"]).reset_index(drop=True)
    return allx

def asia_symbols():
    out = []
    try:
        import refresh_china_stock_prices as rc
        from china_stock_universe import collectable
        st = MemStore(); rc.prepare(st, date.today())
        roster = json.loads(st.saved["china_stocks.json"])
        out += [(r["exchange"], r["symbol"]) for r in collectable(roster)]
        print("ROSTER_CN_HK", len(out), flush=True)
    except Exception as e:
        print("ROSTER_CN_HK_ERR", type(e).__name__, str(e)[:200], flush=True)
    try:
        import refresh_japan_candidate_prices as rj
        from io import BytesIO
        from japan_topix500 import JPX_FILE, build_roster
        from japan_stock_research import fetch_master_symbols
        r = requests.get(JPX_FILE, timeout=30)
        frame = pd.read_excel(BytesIO(r.content), dtype=str, engine="openpyxl")
        ros = build_roster(frame, r.content, JPX_FILE, fetch_master_symbols(None), date.today())
        jp = [("TSE", m["symbol"]) for m in ros["members"] if m["kis_master"]]
        print("ROSTER_JP", len(ros["members"]), len(jp), flush=True)
        out += jp
    except Exception as e:
        print("ROSTER_JP_ERR", type(e).__name__, str(e)[:200], flush=True)
    return out

if PART.startswith("US"):
    allx = us_symbols(); n = int(PART[2:]) - 1
    items = [(r.exchange, r.symbol) for i, r in enumerate(allx.itertuples()) if i % 3 == n]
    mk = "US"
else:
    items = asia_symbols(); mk = "ASIA"
print("PLAN", PART, len(items), flush=True)
c = KISOverseasPrices()
for attempt in range(6):  # KIS limits token issuance; parallel parts wait and retry
    try:
        c._get_token(); break
    except Exception as e:
        print("TOKEN_RETRY", attempt, type(e).__name__, flush=True); time.sleep(70)
t_start = time.monotonic(); fails = 0
for i, (exch, sym) in enumerate(items):
    t0 = time.monotonic()
    try:
        headers = {"authorization": f"Bearer {c._get_token()}", "appkey": c.app_key, "appsecret": c.app_secret,
                   "tr_id": "HHDFS76200200", "custtype": "P"}
        r, p = request_with_token_recovery(c, PATH, headers, {"AUTH": "", "EXCD": exch, "SYMB": sym}, 1.0, allow_refresh=True)
        p = p or {}; o = p.get("output") or {}
        print("R|%s|%s|%s|%s|%s|%s|%s|%s|%s|%.2f" % (mk, exch, sym, p.get("rt_cd"), p.get("msg_cd"),
              o.get("curr"), o.get("tomv"), o.get("shar"), o.get("last"), time.monotonic() - t0), flush=True)
    except Exception as e:
        fails += 1
        time.sleep(2)
        print("R|%s|%s|%s|EXC|%s|||||%.2f" % (mk, exch, sym, type(e).__name__, time.monotonic() - t0), flush=True)
        if fails > 200: print("ABORT too many exceptions"); break
print("DONE", PART, len(items), "fails", fails, "seconds %.0f" % (time.monotonic() - t_start), flush=True)
