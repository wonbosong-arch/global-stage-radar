"""Read-only KIS check: do intraday bars give the same close and range as the settled daily bar?

Compares a fixed spread of research stocks for the last session KIS has settled. Saves nothing.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import time

import pandas as pd

from refresh_candidate_prices import CANDIDATES, PRICES
from us_regular_close import intraday_bars, regular_session, unsettled

SAMPLE = 200
ALWAYS = ("XMTR", "TPC", "VSEC", "WING", "NCNO", "REG", "TOWN")


def main():
    from kis_provider import KISOverseasPrices

    prices = pd.read_csv(PRICES, dtype={"symbol": str})
    exchange = pd.read_csv(CANDIDATES, dtype=str).drop_duplicates("symbol").set_index("symbol").exchange
    current = sorted(prices[prices.date.eq(prices.date.max())].symbol)
    chosen = sorted({*current[::max(1, len(current) // SAMPLE)], *ALWAYS} & set(current))
    client = KISOverseasPrices()
    rows, started = [], time.monotonic()
    intraday_seconds = 0.0
    for symbol in chosen:
        venue = exchange[symbol]
        try:
            bars = client.daily_bars(symbol, exchange=venue, max_pages=1)
            before = time.monotonic()
            minutes = intraday_bars(client, symbol, venue)
            intraday_seconds += time.monotonic() - before
            for bar in bars.tail(2).itertuples():
                day = pd.Timestamp(bar.date).strftime("%Y-%m-%d")
                found = regular_session(minutes, day)
                rows.append({"symbol": symbol, "day": day, "venue": venue, "settled": not unsettled(day),
                             "found": found is not None, "daily": [bar.high, bar.low, bar.close], "intraday": found,
                             "gaps": [abs(a / b - 1) for a, b in zip(found, [bar.high, bar.low, bar.close])]
                             if found else None})
        except Exception as error:  # noqa: BLE001 - one listing never hides the others; no payload in the log
            rows.append({"symbol": symbol, "error": type(error).__name__})
    print("now", datetime.now(timezone.utc).isoformat(), "stocks", len(chosen), "seconds",
          round(time.monotonic() - started), "intraday", round(intraday_seconds))
    frame = pd.DataFrame(rows)
    print("errors", frame.get("error", pd.Series(dtype=str)).value_counts().to_dict())
    for (day, settled), group in frame[frame.day.notna()].groupby(["day", "settled"]):
        good = group[group.found.astype(bool)]
        gaps = pd.DataFrame(good.gaps.tolist(), columns=["high", "low", "close"], index=good.symbol)
        print(json.dumps({"day": day, "settled": bool(settled), "stocks": len(group), "found": len(good),
                          **{f"{name}_over_{limit}": int(gaps[name].gt(limit).sum())
                             for name in gaps for limit in (0.0001, 0.001, 0.005)}}))
        for item in good[gaps.close.gt(0.0005).to_numpy()].head(40).itertuples():
            print("  close differs", item.day, item.venue, item.symbol, item.daily, item.intraday)
        print("  not found", group[~group.found.astype(bool)].symbol.tolist()[:40])


if __name__ == "__main__":
    main()
