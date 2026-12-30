"""One-off read-only check of KIS US minute bars (HHDFS76950200) for issue #507.

Public sample symbols only. Prints counts and ratios, never a price, and saves nothing.
"""
from __future__ import annotations

import json
import statistics as st
import time
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pandas as pd

from kis_provider import KISOverseasPrices, request_with_token_recovery

SYMBOLS = [("NAS", "AAPL"), ("NAS", "MSFT"), ("NAS", "NVDA"), ("NYS", "JPM")]
MINUTE = ("/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice", "HHDFS76950200")
DAILY = ("/uapi/overseas-price/v1/quotations/dailyprice", "HHDFS76240000")
PRICE = ("/uapi/overseas-price/v1/quotations/price", "HHDFS00000300")
# Live-feed tape of 2026-12-29, 09:30-15:00 ET (public watcher log, lastTvol - firstTvol).
TAPE = {"NVDA": 74429374 - 4001567, "AAPL": 8276793 - 153094, "MSFT": 4745280 - 81061}
MARKS = (5, 15, 30, 60)
MAX_PAGES = 22


def get(client, api, params, next_page=False):
    headers = {"authorization": f"Bearer {client._get_token()}", "appkey": client.app_key,
               "appsecret": client.app_secret, "tr_id": api[1], "custtype": "P"}
    if next_page:
        headers["tr_cont"] = "N"
    response, payload = request_with_token_recovery(client, api[0], headers, params, 0.25, allow_refresh=True)
    if not response.ok or not payload or str(payload.get("rt_cd")) != "0":
        raise RuntimeError(f"HTTP {response.status_code} {(payload or {}).get('msg_cd')}")
    return payload


def spread(values):
    values = sorted(v for v in values if v is not None)
    if not values:
        return None
    pick = lambda q: round(values[min(len(values) - 1, int(len(values) * q))], 4)
    return {"n": len(values), "min": pick(0), "p10": pick(0.1), "p50": pick(0.5), "p90": pick(0.9), "max": pick(1)}


def minute_bars(client, excd, symb, nmin):
    rows, keyb, pages, stop, sizes, fields = {}, "", 0, "page_cap", Counter(), {}
    while pages < MAX_PAGES:
        try:
            payload = get(client, MINUTE, {"AUTH": "", "EXCD": excd, "SYMB": symb, "NMIN": str(nmin), "PINC": "1",
                                           "NEXT": "1" if keyb else "", "NREC": "120", "FILL": "", "KEYB": keyb}, bool(keyb))
        except Exception as error:  # noqa: BLE001
            stop = str(error)[:60]
            break
        pages += 1
        if pages == 1:
            head = payload.get("output1") or {}
            head = head[0] if isinstance(head, list) else head
            fields = {"output1": {k: head.get(k) for k in ("stim", "etim", "sktm", "ektm", "next", "more", "nrec")},
                      "output2": sorted((payload.get("output2") or [{}])[0])}
        batch = payload.get("output2") or []
        sizes[len(batch)] += 1
        new = 0
        for r in batch:
            key = r["xymd"] + r["xhms"]
            new += key not in rows
            rows[key] = r
        if not new:
            stop = "no_new_rows"
            break
        oldest = datetime.strptime(min(r["xymd"] + r["xhms"] for r in batch), "%Y%m%d%H%M%S")
        keyb = (oldest - timedelta(minutes=nmin)).strftime("%Y%m%d%H%M%S")
    return rows, {"pages": pages, "stop": stop, "page_sizes": dict(sizes), "fields": fields}


def by_day(rows):
    days = defaultdict(dict)
    for r in rows.values():
        at = datetime.strptime(r["xhms"], "%H%M%S")
        days[r["xymd"]][at.hour * 60 + at.minute - 570] = (float(r["evol"]), float(r["eamt"]), float(r["last"]))
    return days


def cum(day, minutes, field=0):
    return sum(v[field] for i, v in day.items() if 0 <= i < minutes)


def yahoo(symb, interval, period):
    import yfinance
    frame = yfinance.Ticker(symb).history(period=period, interval=interval, prepost=False, auto_adjust=False)
    days = defaultdict(dict)
    for at, row in frame.iterrows():
        days[at.strftime("%Y%m%d")][at.hour * 60 + at.minute - 570 if interval != "1d" else 0] = (float(row["Volume"]),)
    return days


def check(client, excd, symb):
    out = {}
    rows, out["paging"] = minute_bars(client, excd, symb, 1)
    if not rows:
        return out
    days = by_day(rows)
    dates = sorted(days)
    now = datetime.now(timezone.utc)
    newest = max(rows.values(), key=lambda r: r["kymd"] + r["khms"])
    newest_at = datetime.strptime(newest["kymd"] + newest["khms"], "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc) - timedelta(hours=9)
    out["newest_bar_stamp_age_seconds"] = round((now - newest_at).total_seconds())
    out["kst_minus_local_hours"] = dict(Counter(
        (datetime.strptime(r["kymd"] + r["khms"], "%Y%m%d%H%M%S") - datetime.strptime(r["xymd"] + r["xhms"], "%Y%m%d%H%M%S")).total_seconds() / 3600
        for r in rows.values()))
    out["coverage"] = {"rows": len(rows), "dates": len(dates), "first": dates[0], "last": dates[-1],
                       "first_minute_index": spread(min(days[d]) for d in dates), "last_minute_index": spread(max(days[d]) for d in dates),
                       "regular_bars_per_day": spread(sum(0 <= i < 390 for i in days[d]) for d in dates),
                       "bar_at_1600_days": sum(390 in days[d] for d in dates)}
    out["eamt_over_evol_x_last"] = spread(v[1] / (v[0] * v[2]) for d in days.values() for v in d.values() if v[0] and v[2])
    if symb in TAPE and "20261229" in days:
        day = days["20261229"]
        out["vs_live_tape_1229_0930_1500"] = {
            "labels_0930_1459": round(cum(day, 330) / TAPE[symb], 4),
            "labels_0931_1500": round(sum(v[0] for i, v in day.items() if 1 <= i <= 330) / TAPE[symb], 4)}
    try:
        daily = {r["xymd"]: (float(r["tvol"]), float(r.get("tamt") or 0)) for r in
                 get(client, DAILY, {"AUTH": "", "EXCD": excd, "SYMB": symb, "GUBN": "0", "BYMD": "", "MODP": "0"})["output2"]}
        past = [d for d in dates[1:-1] if d in daily and daily[d][0]]
        out["regular_volume_over_kis_daily"] = spread(cum(days[d], 391) / daily[d][0] for d in past)
        out["all_rows_volume_over_kis_daily"] = spread(sum(v[0] for v in days[d].values()) / daily[d][0] for d in past)
        out["regular_amount_over_kis_daily_amount"] = spread(cum(days[d], 391, 1) / daily[d][1] for d in past if daily[d][1])
        price = get(client, PRICE, {"AUTH": "", "EXCD": excd, "SYMB": symb})["output"]
        today = days[dates[-1]]
        out["price_tr"] = {"fields": sorted(price), "all_today_bars_over_tvol": round(sum(v[0] for v in today.values()) / float(price["tvol"]), 4),
                           "regular_today_bars_over_tvol": round(cum(today, 391) / float(price["tvol"]), 4)}
    except Exception as error:  # noqa: BLE001
        out["daily_error"] = f"{type(error).__name__} {str(error)[:60]}"
    try:
        full = yahoo(symb, "1d", "6mo")
        past = [d for d in dates[1:-1] if d in full]
        out["regular_volume_over_yahoo_daily"] = spread(cum(days[d], 390) / full[d][0][0] for d in past if full[d][0][0])
        five = yahoo(symb, "5m", "60d")
        past = [d for d in dates[1:-1] if d in five]
        out["over_yahoo_5m_cumulative"] = {str(m): spread(cum(days[d], m) / cum(five[d], m) for d in past if cum(five[d], m))
                                           for m in (*MARKS, 390)}
        one = yahoo(symb, "1m", "7d")
        shared = [d for d in dates[1:-1] if d in one]
        lags = {}
        for lag in (-1, 0, 1):
            pairs = [(days[d][i + lag][0], v[0]) for d in shared for i, v in one[d].items() if 1 <= i < 389 and i + lag in days[d]]
            lags[str(lag)] = round(st.correlation(*zip(*pairs)), 4) if len(pairs) > 30 else None
        out["kis_label_minus_yahoo_start_correlation"] = lags
    except Exception as error:  # noqa: BLE001
        out["yahoo_error"] = f"{type(error).__name__} {str(error)[:60]}"
    # Full regular days: not the oldest page edge, not today, the bar count of a whole session.
    complete = [d for d in dates[1:-1] if sum(0 <= i < 390 for i in days[d]) >= 385]
    out["complete_days"] = len(complete)
    for window in (10, 15, 20):
        errors = {}
        for m in MARKS:
            found = []
            for k in range(window, len(complete)):
                share = st.median(cum(days[d], m, 1) / cum(days[d], 390, 1) for d in complete[k - window:k])
                found.append(abs(cum(days[complete[k]], m, 1) / share / cum(days[complete[k]], 390, 1) - 1))
            errors[str(m)] = spread(found)
        out[f"out_of_sample_abs_error_{window}d"] = errors
    return out


def latency(client, excd, symb, rounds=3):
    """How long after a minute closes its bar appears and stops changing."""
    out = []
    for _ in range(rounds):
        boundary = (int(time.time()) // 60 + 1) * 60
        local = datetime.fromtimestamp(boundary - 60, ZoneInfo("America/New_York")).strftime("%Y%m%d%H%M00")
        seen = {}
        for after in (2, 5, 10, 20, 40):
            time.sleep(max(0, boundary + after - time.time()))
            payload = get(client, MINUTE, {"AUTH": "", "EXCD": excd, "SYMB": symb, "NMIN": "1", "PINC": "1",
                                           "NEXT": "", "NREC": "120", "FILL": "", "KEYB": ""})
            seen[after] = next((float(r["evol"]) for r in payload["output2"] if r["xymd"] + r["xhms"] == local), None)
        final = seen[40]
        out.append({str(k): (None if v is None or not final else round(v / final, 4)) for k, v in seen.items()})
    return out


# Summed volume of the live feed on 2026-12-29 at 1/3/5/15/30/60 minutes after the open (public watcher log, no break).
LIVE = {"NVDA": [2008316, 3748772, 4981663, 9889457, 15142484, 24548726],
        "AAPL": [394202, 500150, 560016, 875699, 1383979, 2167464],
        "MSFT": [273983, 342654, 393188, 622906, 920661, 1484213]}


def main():
    client = KISOverseasPrices()
    for symb, live in LIVE.items():
        rows, _ = minute_bars(client, "NAS", symb, 1)
        day = by_day(rows)["20261229"]
        print(symb, "rest_over_live", json.dumps({str(m): round(cum(day, m) / v, 4) for m, v in zip((1, 3, 5, 15, 30, 60), live)}), flush=True)


if __name__ == "__main__":
    main()
