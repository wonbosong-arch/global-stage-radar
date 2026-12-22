"""Read-only KIS check: does the new venue of each reviewed listing transfer continue the saved history?

Uses the same rule as the collection (docs/us-listing-status.md). Prints counts and dates only and saves nothing.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
from zoneinfo import ZoneInfo

import pandas as pd

from candidate_refresh_state import validate_prices
from market_data import completed_bar_cutoff_date
from refresh_candidate_prices import PRICES, transferred_listing_bars
from us_listing_events import saved_listing_status


def check(client, saved, transfers, now):
    results = []
    for (exchange, symbol), event in sorted(transfers.items()):
        venue = event.successor.split(":", 1)[0]
        effective = event.effective.isoformat()
        item = {"listing": f"{exchange}:{symbol}", "new_listing": event.successor, "effective_date": effective}
        try:
            bars = client.daily_bars(symbol, exchange=venue, max_pages=1, pause_seconds=1.0)
            bars = bars if bars.empty else validate_prices(bars, symbol)
            if not bars.empty:
                bars = bars[bars.date.le(completed_bar_cutoff_date(venue, now_kst=now))]
            bars = transferred_listing_bars(bars, saved, symbol, effective) if not bars.empty else bars
            item.update(status="continues_saved_history" if len(bars) else "no_data", sessions=len(bars),
                        traded_sessions=int(bars.volume.gt(0).sum()) if len(bars) else 0,
                        first_session=bars.date.min() if len(bars) else None,
                        latest_session=bars.date.max() if len(bars) else None)
        except Exception as error:  # noqa: BLE001 - one listing never hides the others; no payload in the log
            item["status"] = type(error).__name__
        results.append(item)
    return results


def main():
    from kis_provider import KISOverseasPrices

    transfers = {key: event for key, event in saved_listing_status()[0].items() if event.status == "listing_transferred"}
    now = datetime.now(timezone.utc).astimezone(ZoneInfo("Asia/Seoul"))
    results = check(KISOverseasPrices(), pd.read_csv(PRICES, dtype={"symbol": str}), transfers, now)
    print(json.dumps({"checked": len(results), "prices_saved": False, "details": results}, ensure_ascii=False, indent=1))
    # An unconfirmed venue stays locked in the product; here it must be visible as a failed check.
    return 0 if all(item["status"] == "continues_saved_history" for item in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
