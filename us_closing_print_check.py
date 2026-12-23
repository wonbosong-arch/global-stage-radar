"""Read-only KIS check of US closes that look like a stray closing print.

A suspect is the latest saved bar whose close sits on the day's high or low after a move far outside the
stock's usual range, without the volume such a move normally brings. KIS is asked again through three
separate answers (daily bars, price detail, minute bars). Saves nothing.
"""
from __future__ import annotations

import json

import pandas as pd

from refresh_candidate_prices import PRICES

MOVE_SIGMA = 4.0
MAX_RELATIVE_VOLUME = 1.1
EDGE = 0.001
MINUTE_PATH = "/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice"
MINUTE_TR_ID = "HHDFS76950200"


def suspects(prices):
    """Latest-session rows with the stray-closing-print signature."""
    frame = prices.sort_values(["symbol", "date"]).copy()
    groups = frame.groupby("symbol")
    frame["previous_close"] = groups.close.shift()
    frame["relative_volume"] = frame.volume / groups.volume.transform(lambda v: v.shift().rolling(20).mean())
    sigma = groups.close.transform(lambda c: c.pct_change().shift().rolling(60).std())
    frame["sigmas"] = (frame.close / frame.previous_close - 1) / sigma
    edge = (frame.close - frame.low).abs().le(EDGE * frame.close) | (frame.close - frame.high).abs().le(EDGE * frame.close)
    hit = frame.date.eq(frame.date.max()) & edge & frame.sigmas.abs().gt(MOVE_SIGMA) & \
        frame.relative_volume.lt(MAX_RELATIVE_VOLUME)
    return frame[hit]


def minute_bars(client, exchange, symbol):
    from kis_provider import request_with_token_recovery
    headers = {"authorization": f"Bearer {client._get_token()}", "appkey": client.app_key,
               "appsecret": client.app_secret, "tr_id": MINUTE_TR_ID, "custtype": "P"}
    params = {"AUTH": "", "EXCD": exchange, "SYMB": symbol, "NMIN": "5", "PINC": "1", "NEXT": "",
              "NREC": "120", "FILL": "", "KEYB": ""}
    _, payload = request_with_token_recovery(client, MINUTE_PATH, headers, params, 1.0, allow_refresh=True)
    return (payload or {}).get("output2") or []


def main():
    from kis_provider import KISOverseasPrices
    from sites.market_caps import price_detail

    prices = pd.read_csv(PRICES, dtype={"symbol": str})
    exchanges = pd.read_csv("data/stock_universe_candidates.csv", dtype=str).set_index("symbol").exchange
    client = KISOverseasPrices()
    for row in suspects(prices).itertuples():
        venue = exchanges[row.symbol]
        item = {"listing": f"{venue}:{row.symbol}", "date": row.date, "previous_close": row.previous_close,
                "saved": [row.open, row.high, row.low, row.close, row.volume]}
        try:
            bars = client.daily_bars(row.symbol, exchange=venue, max_pages=1, pause_seconds=1.0)
            item["daily_again"] = bars.tail(2).astype(str).values.tolist()
            detail = price_detail(client, venue, row.symbol).get("output") or {}
            item["detail"] = {k: detail.get(k) for k in ("open", "high", "low", "last", "base", "tvol", "pvol")}
            minutes = [m for m in minute_bars(client, venue, row.symbol) if "1530" <= str(m.get("xhms"))[:4] <= "1605"]
            item["minutes"] = [[m.get(k) for k in ("xymd", "xhms", "open", "high", "low", "last", "evol")] for m in minutes]
        except Exception as error:  # noqa: BLE001 - one listing never hides the others; no payload in the log
            item["status"] = type(error).__name__
        print(json.dumps(item, ensure_ascii=False, default=str))


if __name__ == "__main__":
    main()
