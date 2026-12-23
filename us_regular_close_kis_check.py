"""Read-only KIS check of the regular-close rule against closes KIS has since settled. Saves nothing.

Each sampled stock's last settled bar gets a false after-hours print (10% away). The rule must bring back
the settled close from intraday bars alone. See docs/us-regular-close.md.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import time

import pandas as pd

from refresh_candidate_prices import CANDIDATES, PRICES
from us_regular_close import US_EXCHANGES, session_close, settle_latest_bar, unsettled

SAMPLE = 80
FALSE_PRINT = 0.9
MIN_WITHIN = 0.95


def check(client, prices, exchanges, sample=SAMPLE):
    prices = prices[prices.symbol.map(exchanges).isin(US_EXCHANGES)]
    day = max(value for value in prices.date.unique() if not unsettled(value) and session_close(value))
    # The day before the latest one was fetched again after it settled.
    if day == prices.date.max():
        day = sorted(prices.date.unique())[-2]
    settled = prices[prices.date.eq(day) & prices.volume.gt(0)].sort_values("symbol")
    settled = settled.iloc[::max(1, len(settled) // sample)]
    during = session_close(day) + timedelta(hours=1)
    result = {"day": day, "stocks": len(settled), "statuses": {}, "exact": 0, "within_0.5%": 0, "misses": []}
    for row in settled.itertuples():
        false = row.close * FALSE_PRINT
        bar = pd.DataFrame([{"date": day, "symbol": row.symbol, "open": row.open, "high": row.high,
                             "low": min(row.low, false), "close": false, "volume": row.volume}])
        fixed, status = settle_latest_bar(client, bar, row.symbol, exchanges[row.symbol], now=during)
        result["statuses"][status] = result["statuses"].get(status, 0) + 1
        gap = abs(float(fixed.close.iloc[0]) / row.close - 1)
        result["exact"] += int(gap < 1e-5)
        result["within_0.5%"] += int(gap <= 0.005)
        if gap > 0.001 or abs(float(fixed.low.iloc[0]) / row.low - 1) > 0.01:
            result["misses"].append([row.symbol, [row.high, row.low, row.close],
                                     [float(fixed[name].iloc[0]) for name in ("high", "low", "close")]])
    return result


def main():
    from kis_provider import KISOverseasPrices

    started = time.monotonic()
    exchanges = pd.read_csv(CANDIDATES, dtype=str).drop_duplicates("symbol").set_index("symbol").exchange.to_dict()
    result = check(KISOverseasPrices(), pd.read_csv(PRICES, dtype={"symbol": str}), exchanges)
    print(datetime.now(timezone.utc).isoformat(), "seconds", round(time.monotonic() - started), json.dumps(result))
    return 0 if result["within_0.5%"] >= MIN_WITHIN * result["stocks"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
