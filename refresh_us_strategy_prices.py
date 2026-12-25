"""Collect SPY daily bars without dividend adjustment from KIS for the strategy menu."""
from __future__ import annotations

from datetime import datetime, timedelta
import os
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd

from market_data import completed_bar_cutoff_date
from us_regular_close import settle_latest_bar

PATH = Path(__file__).resolve().parent / "data" / "us_strategy_prices.csv"
SYMBOL, EXCHANGE = "SPY", "AMS"
COLUMNS = ["date", "symbol", "open", "high", "low", "close", "volume"]
# KIS overseas daily history starts in 2007; asking earlier only ends the paging.
BACKFILL_START = "2007-01-01"


def fetch(client, start, pause_seconds=0.5, max_pages=80):
    """Page backwards from the latest bar until `start` or the provider's first bar."""
    pages, cursor = [], None
    for _ in range(max_pages):
        page = client.daily_bars(SYMBOL, EXCHANGE, end_date=cursor, max_pages=1,
                                 pause_seconds=pause_seconds, adjusted=False)
        if page.empty:
            break
        page = page.assign(date=pd.to_datetime(page.date).dt.strftime("%Y-%m-%d"), symbol=SYMBOL)[COLUMNS]
        oldest = datetime.strptime(page.date.min(), "%Y-%m-%d")
        following = (oldest - timedelta(days=1)).strftime("%Y%m%d")
        if cursor is not None and following >= cursor:
            break
        pages.append(page)
        cursor = following
        if page.date.min() <= start:
            break
    return pd.concat(pages, ignore_index=True) if pages else pd.DataFrame(columns=COLUMNS)


def refresh(client, path=PATH, now=None):
    """Merge new bars into the stored file. The first run backfills."""
    now = now or datetime.now(ZoneInfo("Asia/Seoul"))
    existing = pd.read_csv(path, dtype={"symbol": str}) if path.exists() else pd.DataFrame(columns=COLUMNS)
    start = BACKFILL_START
    if not existing.empty:
        start = (datetime.strptime(existing.date.max(), "%Y-%m-%d") - timedelta(days=14)).strftime("%Y-%m-%d")
    fresh = fetch(client, start)
    if fresh.empty:
        raise RuntimeError("KIS returned no SPY bars.")
    fresh = fresh[fresh.date <= str(completed_bar_cutoff_date(EXCHANGE, now))].sort_values("date")
    # The morning run can see after-hours prints in the latest bar.
    fresh, _ = settle_latest_bar(client, fresh.reset_index(drop=True), SYMBOL, EXCHANGE)
    merged = fresh if existing.empty else pd.concat([existing, fresh], ignore_index=True)
    merged = merged.drop_duplicates(["date", "symbol"], keep="last").sort_values("date")
    path.parent.mkdir(parents=True, exist_ok=True)
    merged[COLUMNS].to_csv(path, index=False)
    return (merged.date.min(), merged.date.max(), len(merged))


if __name__ == "__main__":
    from kis_provider import KISOverseasPrices

    print(refresh(KISOverseasPrices(app_key=os.environ.get("KIS_APP_KEY"), app_secret=os.environ.get("KIS_APP_SECRET"))))
