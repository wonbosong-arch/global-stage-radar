"""List US research stocks with under a year of saved bars and no reviewed listing day.

Read-only. A row is only a candidate (it may be a transfer, a ticker change or missing
history): add it to data/us_new_listings.json only with a verified first trading day.
"""
from __future__ import annotations

import json
from pathlib import Path

import pandas as pd

DATA = Path(__file__).resolve().parent / "data"


def unregistered(prices, universe, registered, today):
    first = prices.groupby("symbol").date.min()
    cutoff = (today - pd.DateOffset(years=1)).date().isoformat()
    found = []
    for row in universe.drop_duplicates("symbol").itertuples():
        listing, day = f"{row.exchange}:{row.symbol}", first.get(row.symbol)
        if day is not None and str(day) > cutoff and listing not in registered:
            found.append((listing, str(day), row.name))
    return sorted(found, key=lambda item: item[1])


if __name__ == "__main__":
    prices = pd.read_csv(DATA / "candidate_daily_prices.csv", usecols=["symbol", "date"], dtype=str)
    universe = pd.read_csv(DATA / "stock_universe_candidates.csv", dtype=str)
    saved = json.loads((DATA / "us_new_listings.json").read_text(encoding="utf-8"))
    for item in unregistered(prices, universe, saved["listings"], pd.Timestamp(prices.date.max())):
        print(*item, "(held: " + saved["pending"][item[0]]["reason"] + ")" if item[0] in saved.get("pending", {}) else "", sep="\t")
