"""Read-only market-cap source trial (KIS price-detail, Yahoo, MarketScreener probe).
Prints public market values to the log only; saves nothing; no secrets printed."""
import os, re, sys, time, json
import requests
from kis_provider import KISOverseasPrices, request_with_token_recovery

SAMPLES = {
 "US": ("NAS NYS AMS".split(), [("NAS","AAPL"),("NAS","NVDA"),("NYS","JPM"),("NYS","KO"),("NAS","COST"),("NYS","CAT"),("NAS","PANW"),("NYS","CRM"),("NAS","ROKU"),("NYS","ETSY"),
        ("NAS","SMCI"),("NYS","DECK"),("NAS","LSCC"),("NYS","SKX"),("NAS","CELH"),("NYS","BABA"),("NAS","PDD"),("NYS","TSM"),("NAS","GOOGL"),("NAS","GOOG")]),
 "JP": (["TSE"], [("TSE",c) for c in "7203 6758 8306 9984 6861 4063 8035 9432 7974 4502 6501 8058 2914 4519 6098 9983 2432 4768 6371 7911".split()]),
 "CN": (["SHS","SZS"], [("SHS",c) for c in "600519 601318 600036 601899 600900 603288 688981 600276 601012 603259".split()]
        + [("SZS",c) for c in "000858 000333 000651 002594 300750 002415 000725 002475 000063 002714".split()]),
 "HK": (["HKS"], [("HKS",c) for c in "00700 09988 00939 01299 02318 00941 01211 03690 00883 02020 01810 00388 01024 02269 06862 01113 00669 02382 09618 01093".split()]),
}
YF = {"NAS":"{s}","NYS":"{s}","AMS":"{s}","TSE":"{s}.T","SHS":"{s}.SS","SZS":"{s}.SZ","HKS":"{h}.HK"}

def kis_detail(client, exch, sym):
    t0=time.monotonic()
    headers={"authorization":f"Bearer {client._get_token()}","appkey":client.app_key,"appsecret":client.app_secret,
             "tr_id":"HHDFS76200200","custtype":"P"}
    r,p=request_with_token_recovery(client,"/uapi/overseas-price/v1/quotations/price-detail",headers,
        {"AUTH":"","EXCD":exch,"SYMB":sym},1.0,allow_refresh=True)
    return (p or {}), time.monotonic()-t0

def num(x):
    try: return float(str(x).replace(",",""))
    except Exception: return None

def main():
    out={}
    c=KISOverseasPrices()
    first=True
    for mk,(_,items) in SAMPLES.items():
        for exch,sym in items:
            try:
                p,dt=kis_detail(c,exch,sym)
            except Exception as e:
                print(f"KIS|{mk}|{exch}|{sym}|ERR {type(e).__name__}"); continue
            o=p.get("output") or {}
            if first:
                print("KIS_KEYS", sorted(o.keys())); first=False
            print("KIS|%s|%s|%s|rt=%s|msg=%s|curr=%s|tomv=%s|shar=%s|last=%s|tamt=%s|t_xprc=%s|dt=%.2f"%(
                mk,exch,sym,p.get("rt_cd"),p.get("msg_cd"),o.get("curr"),o.get("tomv"),o.get("shar"),o.get("last"),o.get("tamt"),o.get("t_xprc"),dt))
            out[(mk,exch,sym)]=o
    # Yahoo
    try:
        import yfinance as yf
        for mk,(_,items) in SAMPLES.items():
            for exch,sym in items:
                t=YF[exch].format(s=sym,h=sym.zfill(4)[-4:] if exch=="HKS" else sym)
                try:
                    fi=yf.Ticker(t).fast_info
                    print(f"YF|{mk}|{exch}|{sym}|{t}|cap={fi.get('marketCap')}|ccy={fi.get('currency')}|last={fi.get('lastPrice')}")
                except Exception as e:
                    print(f"YF|{mk}|{exch}|{sym}|{t}|ERR {type(e).__name__}")
                time.sleep(0.4)
    except Exception as e:
        print("YF_FAIL",type(e).__name__)
    # MarketScreener probes
    ua={"User-Agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36","Accept-Language":"en"}
    for u in ["https://www.marketscreener.com/","https://www.marketscreener.com/search/?q=toyota","https://www.marketscreener.com/stock-exchange/shares/",
              "https://www.marketscreener.com/stock-exchange/shares/japan-110/","https://www.marketscreener.com/screener/",
              "https://www.marketscreener.com/robots.txt"]:
        try:
            r=requests.get(u,headers=ua,timeout=25)
            body=r.text
            links=sorted(set(re.findall(r'/quote/stock/[A-Z0-9\-]+/',body)))[:5]
            print(f"MS|{u}|{r.status_code}|len={len(body)}|quote_links={links}|cap_word={'apitalization' in body}|server={r.headers.get('server')}")
            if u.endswith("robots.txt"): print("MS_ROBOTS", body[:800].replace("\n"," / "))
        except Exception as e:
            print(f"MS|{u}|ERR {type(e).__name__} {str(e)[:120]}")
        time.sleep(2)
main()
